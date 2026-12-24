/**
 * Regression cases for the rule-samples harness. A rule's registry samples are
 * its canonical pair; a case is one more decision the rule must keep (a false
 * positive once fixed, a shape it must still catch), written as a sample and
 * proven through the same real audit.
 */
import type { RuleSample } from '../../../analyzers/ruleRegistry.js';

/** One regression case: a sample, plus what its findings must show. */
export interface CaseSample extends RuleSample {
  /** The decision this case pins, in a phrase. */
  readonly name: string;
  /** An invalid case raises exactly this many findings of its rule in a full audit. */
  readonly count?: number;
  /** Each string appears in the message or suggestion of one of the case's findings. */
  readonly mentions?: readonly string[];
  /** Every finding of the rule on the case's own file is at this line (and column, when given). */
  readonly at?: { readonly line: number; readonly column?: number };
}

/** Regression cases by rule ID. */
export type CaseSamples = Readonly<Record<string, { readonly valid?: readonly CaseSample[]; readonly invalid?: readonly CaseSample[] }>>;

/**
 * Merge several areas' cases into one table.
 *
 * @param areas - Each area's cases by rule ID.
 * @returns Every case, grouped by rule ID and kind.
 */
export function mergeCases(...areas: readonly CaseSamples[]): CaseSamples {
  const out: Record<string, { valid: CaseSample[]; invalid: CaseSample[] }> = {};
  for (const area of areas) {
    for (const [rule, cases] of Object.entries(area)) {
      const slot = (out[rule] ??= { valid: [], invalid: [] });
      slot.valid.push(...(cases.valid ?? []));
      slot.invalid.push(...(cases.invalid ?? []));
    }
  }
  return out;
}
