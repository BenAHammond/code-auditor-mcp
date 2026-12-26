/**
 * Runs one rule: its prepare step (when it has one) with the host's services,
 * then its analyze over the facts and the prepared data. Every rule runner
 * goes through here, so no analyze is ever handed a service.
 */
import type { AnalysisContext, Finding, HostServices, Needs, RuleDefinition } from './types.js';

/**
 * Analyze one rule.
 *
 * @param rule - The rule.
 * @param ctx - Its analysis context (facts, thresholds, channels) — data only.
 * @param host - The services its prepare step may call.
 * @returns The rule's findings.
 */
export async function analyzeRule<N extends Needs>(
  rule: RuleDefinition<N>,
  ctx: AnalysisContext<N>,
  host: HostServices,
): Promise<readonly Finding[]> {
  const prepared = rule.prepare ? await rule.prepare({ ...ctx, ...host }) : undefined;
  return rule.analyze(prepared === undefined ? ctx : { ...ctx, prepared });
}
