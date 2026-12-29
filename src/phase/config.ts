/**
 * Threshold resolution for the phase model's rules.
 *
 * The rules read *flat* threshold keys with documented fallbacks (solid's
 * `maxMethodComplexity`, data-access's `joinedTableCount`, …). Each rule's
 * thresholds are its analyzer namespace's runtime default
 * (`RUNTIME_DEFAULT_CONFIGS`) under the user's `analyzerConfigs`, with the one
 * nested key the rules read flat flattened
 * (`performanceThresholds.joinedTableCount` → `joinedTableCount`).
 */

import { MIGRATED_RULES } from './rules/registry.js';
import { RUNTIME_DEFAULT_CONFIGS } from '../config/effectiveConfig.js';
import type { ThresholdValues } from './types.js';
import { groupThresholds, switchedOn, type ProfileGroup, type RuleSwitches } from './profileThresholds.js';

/**
 * Resolve the per-rule threshold map for every migrated rule from the
 * pipeline's per-analyzer config (user overrides only — defaults come from
 * {@link RUNTIME_DEFAULT_CONFIGS}).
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
 * (`enabledBy`) whose switch the resolved thresholds do not carry, and each
 * rule whose off switch (`disabledBy`) they set to `false` — unless a path
 * profile's overrides switch it on for some files (it then runs for those).
 *
 * Edit-scoped rules (`judgesEdits`) run only when the run has an edit to judge;
 * whole-repository rules (`judgesWholeRepository`) only when the run is not scoped.
 *
 * @param thresholds - The per-rule thresholds from {@link resolvePhaseThresholds}.
 * @param editJudged - Whether the run knows the lines its edit added.
 * @param scoped - Whether the run reads only a subset of the project's files.
 * @param groups - The run's path-profile groups, whose overrides may switch a rule on.
 * @returns The enabled rule ids.
 */
export function enabledPhaseRules(thresholds: ReadonlyMap<string, ThresholdValues>, editJudged = false, scoped = false, groups: readonly ProfileGroup[] = []): Set<string> {
  const onSomewhere = (rule: RuleSwitches & { id: string }): boolean => {
    const base = thresholds.get(rule.id) ?? {};
    return switchedOn(rule, base) || groups.some((g) => switchedOn(rule, groupThresholds(rule, base, g.overrides) ?? base));
  };
  return new Set(
    MIGRATED_RULES
      .filter(onSomewhere)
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
