/**
 * Shortcuts: constructs that make a check pass by silencing it. The rules
 * here are the edit-loop's own failure mode: in an agent's edit, a focused
 * test or an unexplained suppression is how a failing check goes quiet.
 */
import { declareNeeds } from '../languageCoverage.js';
import type { RuleDefinition, Finding, SilencedCheckFact } from '../types.js';
import { RULE_REGISTRY } from '../../analyzers/ruleRegistry.js';

const META = RULE_REGISTRY['silenced-check'];

const SHORTCUT_NEEDS = declareNeeds({
  typescript: { reads: ['silenced-checks'] },
  go: { reads: ['silenced-checks'] },
  lua: { unsupported: true },
});
type ShortcutNeeds = typeof SHORTCUT_NEEDS;

/**
 * One finding per silencing construct, numbered per file and construct so two
 * `@ts-ignore`s in one file keep distinct identities.
 * @param facts - The silenced-check facts of every file.
 * @returns The findings.
 */
export function detectSilencedChecks(facts: readonly SilencedCheckFact[]): Finding[] {
  const findings: Finding[] = [];
  const ordinals = new Map<string, number>();
  for (const f of facts) {
    const base = `${f.file}:${f.construct}`;
    const n = (ordinals.get(base) ?? 0) + 1;
    ordinals.set(base, n);
    findings.push({
      ruleId: 'silenced-check',
      severity: 'high',
      message: `Silenced check: \`${f.construct}\` — ${f.missing}.`,
      file: f.file,
      line: f.line,
      column: f.column,
      symbol: n > 1 ? `${f.construct}:${n}` : f.construct,
    });
  }
  return findings;
}

const silencedCheck: RuleDefinition<ShortcutNeeds> = {
  id: 'silenced-check',
  judgesEdits: true,
  analyzer: 'shortcuts',
  needs: SHORTCUT_NEEDS,
  severity: 'high',
  message: META.message,
  docs: META.docs,
  thresholds: META.thresholds,
  samples: META.samples,
  analyze(ctx): Finding[] {
    return detectSilencedChecks(ctx.facts['silenced-checks']);
  },
};

/** The shortcut rules, in registry order. */
export const shortcutRules: readonly RuleDefinition<ShortcutNeeds>[] = [silencedCheck];
