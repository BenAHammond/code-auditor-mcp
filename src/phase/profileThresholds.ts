/**
 * Path-profile thresholds for the phase rules. A profile's `overrides` set a
 * rule's thresholds for the files it matches (`maxLinesPerMethod: 50` under
 * `src/**`, `requireFunctionDocs: false` under `scripts/**`). The phase rules
 * read one set of thresholds per run, so overrides used to reach none of them.
 * Now the files are grouped by the overrides that apply to them, and a rule
 * whose thresholds a group changes runs again for that group with them, its
 * findings kept for that group's files only. Facts are built once: a rule
 * still sees every file, so a cross-file rule judges a file in full context.
 */
import type { RuleDefinition, ThresholdValues } from './types.js';

/** A rule's on and off switches: all these helpers read of it. */
export type RuleSwitches = Pick<RuleDefinition<never>, 'enabledBy' | 'disabledBy'>;

/** Files that share one set of path-profile overrides. */
export interface ProfileGroup {
  readonly files: ReadonlySet<string>;
  readonly overrides: ThresholdValues;
}

/**
 * Group files by the overrides their path profiles merge to. Files no profile
 * overrides anything for form no group: they run with the run's thresholds.
 * @param files - The run's files.
 * @param overridesOf - A file's merged profile overrides (gate and analysis switches excluded).
 * @returns One group per distinct non-empty set of overrides.
 */
export function profileGroups(files: readonly string[], overridesOf: (file: string) => ThresholdValues): ProfileGroup[] {
  const byKey = new Map<string, { files: Set<string>; overrides: ThresholdValues }>();
  for (const file of files) {
    const overrides = overridesOf(file);
    if (Object.keys(overrides).length === 0) continue;
    const key = JSON.stringify(Object.entries(overrides).sort(([a], [b]) => a.localeCompare(b)));
    const group = byKey.get(key) ?? { files: new Set<string>(), overrides };
    group.files.add(file);
    byKey.set(key, group);
  }
  return [...byKey.values()];
}

/**
 * The thresholds a rule runs with for a group, or undefined when the group's
 * overrides change nothing the rule reads: a key its thresholds carry, or its
 * on/off switch (`enabledBy`, `disabledBy`), set to a different value.
 * @param rule - The rule.
 * @param base - The rule's thresholds for the run.
 * @param overrides - The group's overrides.
 * @returns The merged thresholds, or undefined.
 */
export function groupThresholds(rule: RuleSwitches, base: ThresholdValues, overrides: ThresholdValues): ThresholdValues | undefined {
  const reads = (key: string): boolean => key in base || key === rule.enabledBy || key === rule.disabledBy;
  const changed = Object.entries(overrides).filter(([key, value]) => reads(key) && JSON.stringify(base[key]) !== JSON.stringify(value));
  return changed.length > 0 ? { ...base, ...Object.fromEntries(changed) } : undefined;
}

/**
 * Whether a rule's switches let it run under these thresholds: an opt-in rule
 * (`enabledBy`) needs its key set, a rule with an off switch (`disabledBy`)
 * must not have it set to false.
 * @param rule - The rule.
 * @param thresholds - The thresholds it would run with.
 * @returns Whether it runs.
 */
export function switchedOn(rule: RuleSwitches, thresholds: ThresholdValues | undefined): boolean {
  if (rule.enabledBy && thresholds?.[rule.enabledBy] == null) return false;
  if (rule.disabledBy && thresholds?.[rule.disabledBy] === false) return false;
  return true;
}
