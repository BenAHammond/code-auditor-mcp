/**
 * Whether the SQL a database call sends can carry injected values. The verdict
 * is decided here, from the evidence a language reader gathers per call
 * (QuerySqlEvidence) and the two corrections only the whole corpus can make:
 * a wrapper another file shows binds its parameters, and unproven parts that
 * another file settles (Go sibling constants, a TypeScript imported validator).
 */

import type { QuerySqlEvidence } from '../facts/dataAccess.js';

/** How a call's SQL is built, as the data-access findings report it. */
export interface QuerySecurityVerdict {
  /** The SQL's values are bound as parameters (a bind chain, a parameterizing
   *  tagged template, or a wrapper that binds). */
  readonly parameterized: boolean;
  /** Values written into the SQL text that nothing proves safe. */
  readonly injectionRisk: boolean;
  /** Every such value is quote-escaped by hand: defended, though not bound. */
  readonly escaped: boolean;
}

/** What the corpus knows about one call that its own file does not show. */
export interface CorpusSqlCorrections {
  /** The call goes through a wrapper that another file shows binds its parameters. */
  readonly boundByLearnedWrapper?: boolean;
  /**
   * Whether another file settles every unproven part. Asked only when there is
   * a risk to settle, with the names those parts rest on.
   */
  readonly settledElsewhere?: (siblingConstants: readonly string[]) => boolean;
}

const NO_RISK: QuerySecurityVerdict = { parameterized: false, injectionRisk: false, escaped: false };
const BOUND: QuerySecurityVerdict = { parameterized: true, injectionRisk: false, escaped: false };

/**
 * Decide how a call's SQL is built from the evidence read for it.
 *
 * @param evidence - What the reader found at the call.
 * @param corpus - The corpus-level corrections, when the caller has them.
 * @returns Parameterized; else at risk when some value part is unproven and
 *   no other file settles it, escaped when every such part is quote-escaped.
 */
export function judgeQuerySecurity(
  evidence: QuerySqlEvidence,
  corpus: CorpusSqlCorrections = {},
): QuerySecurityVerdict {
  if (evidence.boundByChain || evidence.parameterizingTag || corpus.boundByLearnedWrapper) return BOUND;
  if (evidence.unprovenParts.length === 0) return NO_RISK;
  // A splice the team reviewed and recorded is not reported again.
  if (evidence.reviewed) return NO_RISK;
  if (corpus.settledElsewhere?.(evidence.siblingConstants)) return NO_RISK;
  return {
    parameterized: false,
    injectionRisk: true,
    escaped: evidence.unprovenParts.every((part) => part.escaped),
  };
}
