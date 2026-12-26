/**
 * Runs one rule: its prepare step (when it has one) with the host's services,
 * then its analyze over the facts and the prepared data. Every rule runner
 * goes through here, so no analyze is ever handed a service.
 *
 * `CODE_AUDITOR_RULE_BOUNDARY=serialized` sends each analyze's data input (facts,
 * prepared data, thresholds, edit scope) through JSON first — what a rule
 * implementation in another language would receive. A fact that only works as
 * a live JS object (a Map, a Set, a function) changes the findings under it.
 */
import type { AnalysisContext, Finding, HostServices, Needs, RuleDefinition } from './types.js';

/** The context fields that are data a port would receive (the rest are output channels). */
const DATA_FIELDS = ['facts', 'prepared', 'formats', 'thresholds', 'projectRoot', 'scoped', 'editLines', 'testDiffs', 'configDiffs', 'deletedFiles', 'testGlobs'] as const;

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
  const withPrepared = prepared === undefined ? ctx : { ...ctx, prepared };
  return rule.analyze(process.env.CODE_AUDITOR_RULE_BOUNDARY === 'serialized' ? acrossJson(withPrepared) : withPrepared);
}

/**
 * The context with its data fields sent through JSON and its channels kept.
 *
 * @param ctx - The analysis context.
 * @returns The same context as a port would see it.
 */
function acrossJson<C extends object>(ctx: C): C {
  const data: Record<string, unknown> = {};
  for (const key of DATA_FIELDS) if (key in ctx) data[key] = (ctx as Record<string, unknown>)[key];
  return { ...ctx, ...JSON.parse(JSON.stringify(data)) };
}
