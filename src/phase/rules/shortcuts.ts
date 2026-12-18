/**
 * Shortcuts: constructs that make a check pass by silencing it. The rules
 * here are the edit-loop's own failure mode: in an agent's edit, a focused
 * test or an unexplained suppression is how a failing check goes quiet.
 */
import { declareNeeds } from '../languageCoverage.js';
import type { RuleDefinition, Finding, SilencedCheckFact, TypeEscapeFact, LeftoverFact } from '../types.js';
import { RULE_REGISTRY } from '../../analyzers/ruleRegistry.js';

const META = RULE_REGISTRY['silenced-check'];
const ESCAPE_META = RULE_REGISTRY['type-escape'];
const MARKER_META = RULE_REGISTRY['work-marker'];
const DEBUGGER_META = RULE_REGISTRY['debugger-statement'];
const PRINT_META = RULE_REGISTRY['debug-print'];

const SHORTCUT_NEEDS = declareNeeds({
  typescript: { reads: ['silenced-checks', 'type-escapes', 'leftovers'] },
  go: { reads: ['silenced-checks', 'type-escapes', 'leftovers'] },
  lua: { unsupported: true },
});
type ShortcutNeeds = typeof SHORTCUT_NEEDS;

/** `debugger` exists only in JavaScript/TypeScript. */
const DEBUGGER_NEEDS = declareNeeds({
  typescript: { reads: ['leftovers'] },
  go: { inapplicable: 'no-debugger-statement' },
  lua: { inapplicable: 'no-debugger-statement' },
});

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

/**
 * One finding per leftover: a work marker, a `debugger`, or a debug print,
 * each under its own rule.
 * @param facts - The leftover facts of every file.
 * @returns The findings.
 */
export function detectLeftovers(facts: readonly LeftoverFact[]): Finding[] {
  return withSymbols(facts.map((f) => ({ ...f, construct: `${f.kind}:${f.construct}` }))).map(([f, symbol]): Finding => {
    const at = { file: f.file, line: f.line, column: f.column, symbol };
    const construct = f.construct.slice(f.kind.length + 1);
    if (f.kind === 'work-marker') {
      return { ruleId: 'work-marker', severity: 'high', message: `Work marker: \`${construct}\` — temporary code named in a comment; finish it or track it outside the code.`, ...at };
    }
    if (f.kind === 'debugger') {
      return { ruleId: 'debugger-statement', severity: 'high', message: 'Debugger statement: `debugger` pauses every run that has a debugger attached.', ...at };
    }
    return { ruleId: 'debug-print', severity: 'high', message: `Debug print: \`${construct}\` writes to stdout from code that is not a program entry point.`, ...at };
  });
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

/** A leftover rule: the leftover findings of one rule id. */
function leftoverRule(
  id: 'work-marker' | 'debugger-statement' | 'debug-print', meta: typeof MARKER_META, needs: ShortcutNeeds | typeof DEBUGGER_NEEDS,
): RuleDefinition<ShortcutNeeds> {
  return {
    id,
    judgesEdits: true,
    analyzer: 'shortcuts',
    needs: needs as ShortcutNeeds,
    severity: 'high',
    message: meta.message,
    docs: meta.docs,
    thresholds: meta.thresholds,
    samples: meta.samples,
    analyze(ctx): Finding[] {
      return detectLeftovers(ctx.facts.leftovers).filter((f) => f.ruleId === id);
    },
  };
}

/** The shortcut rules, in registry order. */
export const shortcutRules: readonly RuleDefinition<ShortcutNeeds>[] = [
  silencedCheck,
  typeEscape,
  leftoverRule('work-marker', MARKER_META, SHORTCUT_NEEDS),
  leftoverRule('debugger-statement', DEBUGGER_META, DEBUGGER_NEEDS),
  leftoverRule('debug-print', PRINT_META, SHORTCUT_NEEDS),
];
