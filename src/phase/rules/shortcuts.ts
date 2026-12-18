/**
 * Shortcuts: constructs that make a check pass by silencing it. The rules
 * here are the edit-loop's own failure mode: in an agent's edit, a focused
 * test or an unexplained suppression is how a failing check goes quiet.
 */
import { declareNeeds } from '../languageCoverage.js';
import type { RuleDefinition, Finding, SilencedCheckFact, TypeEscapeFact } from '../types.js';
import { RULE_REGISTRY } from '../../analyzers/ruleRegistry.js';

const META = RULE_REGISTRY['silenced-check'];
const ESCAPE_META = RULE_REGISTRY['type-escape'];

const SHORTCUT_NEEDS = declareNeeds({
  typescript: { reads: ['silenced-checks', 'type-escapes'] },
  go: { reads: ['silenced-checks', 'type-escapes'] },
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
  return withSymbols(facts).map(([f, symbol]) => ({
    ruleId: 'silenced-check',
    severity: 'high',
    message: `Silenced check: \`${f.construct}\` — ${f.missing}.`,
    file: f.file,
    line: f.line,
    column: f.column,
    symbol,
  }));
}

/**
 * One finding per type escape, numbered per file and construct.
 * @param facts - The type-escape facts of every file.
 * @returns The findings.
 */
export function detectTypeEscapes(facts: readonly TypeEscapeFact[]): Finding[] {
  return withSymbols(facts).map(([f, symbol]) => ({
    ruleId: 'type-escape',
    severity: 'high',
    message: `Type escape: \`${f.construct}\` — ${f.missing}.`,
    file: f.file,
    line: f.line,
    column: f.column,
    symbol,
  }));
}

/** Pair each fact with its symbol: the construct, plus an ordinal from the
 *  second occurrence in a file, so each repeat keeps its own identity. */
function withSymbols<F extends { file: string; construct: string }>(facts: readonly F[]): Array<[F, string]> {
  const ordinals = new Map<string, number>();
  return facts.map((f) => {
    const base = `${f.file}:${f.construct}`;
    const n = (ordinals.get(base) ?? 0) + 1;
    ordinals.set(base, n);
    return [f, n > 1 ? `${f.construct}:${n}` : f.construct];
  });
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

const typeEscape: RuleDefinition<ShortcutNeeds> = {
  id: 'type-escape',
  judgesEdits: true,
  analyzer: 'shortcuts',
  needs: SHORTCUT_NEEDS,
  severity: 'high',
  message: ESCAPE_META.message,
  docs: ESCAPE_META.docs,
  thresholds: ESCAPE_META.thresholds,
  samples: ESCAPE_META.samples,
  analyze(ctx): Finding[] {
    return detectTypeEscapes(ctx.facts['type-escapes']);
  },
};

/** The shortcut rules, in registry order. */
export const shortcutRules: readonly RuleDefinition<ShortcutNeeds>[] = [silencedCheck, typeEscape];
