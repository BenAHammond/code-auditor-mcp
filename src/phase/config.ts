/**
 * Spec 68 §11.1 — threshold resolution for the both-paths phase model.
 *
 * The migrated rules read *flat* threshold keys with documented fallbacks
 * (solid's `maxMethodComplexity`, data-access's `joinedTableCount`, …). The
 * legacy analyzers read the same values through their own namespace config,
 * default-merged inside `analyzeAST` / `analyzeWithFacts`. To serve a migrated
 * rule with the *identical* effective value its legacy path would have used,
 * resolve its thresholds from the same two inputs the analyzer merges — the
 * runtime default (`RUNTIME_DEFAULT_CONFIGS`) under the user's
 * `analyzerConfigs` — then flatten the one nested key the rules read flat
 * (`performanceThresholds.joinedTableCount` → `joinedTableCount`).
 *
 * This is the minimal §10 bridge for the transitional state. §10 proper replaces
 * the dot-path vocabulary and the per-analyzer namespace with the rule/threshold
 * surface; until then the bridge keeps the two paths bit-identical so the parity
 * pins and the production count hold.
 */

import { MIGRATED_RULES } from './rules/registry.js';
import { RUNTIME_DEFAULT_CONFIGS } from '../config/effectiveConfig.js';
import type { ThresholdValues } from './types.js';

/**
 * Resolve the per-rule threshold map for every migrated rule from the
 * pipeline's per-analyzer config (user overrides only — defaults come from
 * {@link RUNTIME_DEFAULT_CONFIGS}, matching the legacy analyzers' internal merge).
 *
 * @param analyzerConfigs - The pipeline's per-analyzer user config overrides.
 * @returns A `ruleId` → `ThresholdValues` map for every migrated rule.
 */
export function resolvePhaseThresholds(
  analyzerConfigs: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
): ReadonlyMap<string, ThresholdValues> {
  const out = new Map<string, ThresholdValues>();

  /** The analyzer's runtime defaults under the user's overrides. */
  const effective = (namespace: string): Record<string, unknown> => ({
    ...((RUNTIME_DEFAULT_CONFIGS[namespace] ?? {}) as Record<string, unknown>),
    ...((analyzerConfigs[namespace] ?? {}) as Record<string, unknown>),
  });
  for (const rule of MIGRATED_RULES) {
    const namespace = rule.analyzer === 'data-access-org-filter' ? 'data-access' : rule.analyzer;
    const own = flattenForNamespace(namespace, effective(namespace));
    const borrowed = Object.entries(rule.borrowsThresholds ?? {}).flatMap(([from, keys]) => {
      const values = effective(from);
      return keys.filter((k) => values[k] !== undefined).map((k) => [k, values[k]] as const);
    });
    out.set(rule.id, { ...Object.fromEntries(borrowed), ...own });
  }

  return out;
}

/**
 * The rules this run enables: every migrated rule, less each opt-in rule
 * (`enabledBy`) whose switch the resolved thresholds do not carry.
 *
 * Edit-scoped rules (`judgesEdits`) run only when the run has an edit to judge;
 * whole-repository rules (`judgesWholeRepository`) only when the run is not scoped.
 *
 * @param thresholds - The per-rule thresholds from {@link resolvePhaseThresholds}.
 * @param editJudged - Whether the run knows the lines its edit added.
 * @param scoped - Whether the run reads only a subset of the project's files.
 * @returns The enabled rule ids.
 */
export function enabledPhaseRules(thresholds: ReadonlyMap<string, ThresholdValues>, editJudged = false, scoped = false): Set<string> {
  return new Set(
    MIGRATED_RULES
      .filter((rule) => !rule.enabledBy || thresholds.get(rule.id)?.[rule.enabledBy] != null)
      .filter((rule) => !rule.judgesEdits || editJudged)
      .filter((rule) => !rule.judgesWholeRepository || !scoped)
      .map((rule) => rule.id),
  );
}

/**
 * Project the analyzer's (default-merged) config onto the flat keys the migrated
 * rules read. Only `data-access` carries a nested knob the rules read flat today.
 */
function flattenForNamespace(namespace: string, config: Record<string, unknown>): ThresholdValues {
  if (namespace === 'data-access') {
    const perf = (config.performanceThresholds ?? {}) as Record<string, unknown>;
    return {
      ...config,
      joinedTableCount: typeof perf.joinedTableCount === 'number' ? perf.joinedTableCount : 4,
    };
  }
  return config as ThresholdValues;
}
