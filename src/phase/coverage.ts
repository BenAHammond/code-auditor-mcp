/**
 * Spec 68 §8 — derived coverage.
 *
 * The legacy pipeline derived per-rule coverage by cross-referencing the
 * registry against the analyzer-results map, a visitor/reducer status machine,
 * and a per-rule `input` mapping (`buildCoverageReport` in pipeline.ts). That
 * required a hand-maintained `input` list per rule — the exact "there is a
 * list to be omitted from" defect class §0 exists to remove — and could only
 * say `unassessed` for a rule with no mapping.
 *
 * Derived coverage inverts the direction: a rule's `needs` *declaration* is the
 * whole story. Every rule already declares the formats it can evaluate and the
 * fact kinds it reads (enforced by the type), so its coverage state is a pure
 * function of (a) whether it fired, (b) whether any of its declared formats was
 * present, (c) whether every declared fact has a producer able to serve a
 * declared format, and (d) whether every declared fact was complete for every
 * file. No per-rule list, no status machine — the declaration is the input.
 *
 * Five states, resolved in precedence order (first match wins):
 *
 *   | # | State          | Trigger                                                        |
 *   |---|----------------|----------------------------------------------------------------|
 *   | 1 | `fired`        | ≥1 finding carries this rule's id                              |
 *   | 2 | `notApplicable`| rule not enabled, or no file of a declared format present      |
 *   | 3 | `cannot-fire`  | a declared fact has no producer for any declared format        |
 *   | 4 | `incomplete`   | a declared fact is missing for ≥1 file (parse/producer/worker) |
 *   | 5 | `clean`        | otherwise — could have fired, produced nothing                 |
 *
 * `incomplete` is §8's replacement for the legacy `unassessed`: it names the
 * *fact* and the *files* that went missing, so a partial run is observable
 * rather than silently recorded as either `clean` (a false negative) or
 * `unassessed` (no provenance). The precedence puts `cannot-fire` above
 * `incomplete` — a structurally broken rule is broken whether or not its input
 * was complete — and `incomplete` above `clean`, because a rule whose declared
 * fact is partially absent cannot honestly assert "could have fired".
 */

import { UNPARSED_STATEMENT_CAUSE, UNPARSED_DDL_CAUSE } from './lifecycleUnparsed.js';
import { PRODUCERS, CORPUS_PRODUCERS } from './producers.js';
import { coverageFormatFor } from './formats.js';
import { readingArms, armFor, LANGUAGE_FORMATS, type LanguageCoverageShape, type SourceLanguage } from './languageCoverage.js';
import type { FactKind, Finding, RuleDefinition } from './types.js';
import type { Format } from '../facts/format.js';
import type { RuleCoverage } from '../types.js';
import { pushTo } from '../core/collections.js';

/** Producer availability: the formats each *file* fact kind can be supplied by. */
function producerFormats(kind: FactKind): ReadonlySet<Format> {
  const formats = (PRODUCERS as Partial<Record<FactKind, Record<string, unknown>>>)[kind];
  return new Set<Format>(formats ? (Object.keys(formats) as Format[]) : []);
}

/** True when `kind` is corpus-produced (format-independent), not a file fact. */
function isCorpusFact(kind: FactKind): boolean {
  return Object.prototype.hasOwnProperty.call(CORPUS_PRODUCERS, kind);
}

/** The declared fact kinds a producer can serve for a present declared format. */
function servable(kind: FactKind, presentDeclared: readonly Format[]): boolean {
  if (isCorpusFact(kind)) return true;
  const formats = producerFormats(kind);
  return presentDeclared.some((f) => formats.has(f));
}

/**
 * Everything `deriveCoverage` needs to state, per rule, whether it ran, found nothing,
 * was skipped or could not judge: the rules, findings, present formats and the run's
 * gaps.
 */
export interface CoverageInput {
  /** The rules in scope (the migrated set, or the whole registry). */
  rules: readonly RuleDefinition<any>[];
  /** The findings produced this run. */
  findings: readonly Finding[];
  /** Formats present in the corpus (discovered files), regardless of parse success. */
  presentFormats: ReadonlySet<Format>;
  /** The enabled rule subset; undefined runs every rule. Disabled rules read
   *  `notApplicable` — a stated skip, not silence (Spec 66 R6). */
  enabledRules?: ReadonlySet<string>;
  /** Why a changed audit could not measure its edit (no git base), when so. */
  editUnavailableReason?: string;
  /** Fact kind → files whose fact is incomplete (parse dropped, producer threw,
   *  or a worker shard was lost). Absent = every declared fact was complete. */
  incompleteFacts?: ReadonlyMap<FactKind, ReadonlySet<string>>;
  /** Rule id → query sites it could not judge (a receiver never proven a DB
   *  handle), each reported as a `cannot-fire` diagnostic. */
  unjudgedSites?: ReadonlyMap<string, { count: number; causes: ReadonlyMap<string, number> }>;
  /** Resolve a rule's analyzer/group label for {@link RuleCoverage.analyzer}.
   *  Defaults to the rule id (the registry mapping is deleted in §15). */
  groupOf?: (ruleId: string) => string;
}

/**
 * Derive per-rule coverage from the rules' declarations and the run's findings.
 *
 * @param input - The run's rules, findings, present formats, and completeness map.
 * @returns One `RuleCoverage` per rule, in the input rule order.
 */
export function deriveCoverage(input: CoverageInput): RuleCoverage[] {
  const countByRule = new Map<string, number>();
  for (const f of input.findings) {
    countByRule.set(f.ruleId, (countByRule.get(f.ruleId) ?? 0) + 1);
  }

  return input.rules.map((rule) => {
    const group = input.groupOf?.(rule.id) ?? rule.id;

    const count = countByRule.get(rule.id) ?? 0;
    if (count > 0) {
      // A rule that fired on some files but whose facts are missing for others
      // still says so: its count is a floor, not the whole answer.
      const partial = incompleteReason(rule.needs.facts as readonly FactKind[], input.incompleteFacts)
        ?? unjudgedReason(rule.id, input.unjudgedSites);
      return { ruleId: rule.id, analyzer: group, state: 'fired', count, ...(partial ? { reason: partial } : {}) } as RuleCoverage;
    }

    if (input.enabledRules && !input.enabledRules.has(rule.id)) {
      return {
        ruleId: rule.id,
        analyzer: group,
        state: 'notApplicable',
        count: 0,
        reason: rule.judgesWholeRepository
          ? `rule "${rule.id}" judges the whole repository and this run is scoped: files outside the scope were not read, so a full audit decides it`
          : rule.judgesEdits
          ? (input.editUnavailableReason
            ? `rule "${rule.id}" judges the lines an edit adds and this run has none to judge: ${input.editUnavailableReason}`
            : `rule "${rule.id}" judges the lines an edit adds, not whole files: it runs in a changed audit, not a full audit`)
          : rule.enabledBy
          ? `rule "${rule.id}" is opt-in: set analyzerConfigs["${rule.analyzer}"].${rule.enabledBy} in .codeauditor.json to run it`
          : rule.disabledBy
          ? `rule "${rule.id}" is turned off: analyzerConfigs["${rule.analyzer}"].${rule.disabledBy} is false, so nothing was judged`
          : `rule "${rule.id}" not enabled`,
      } as RuleCoverage;
    }

    const declared = rule.needs.formats as readonly Format[];
    const presentDeclared = declared.filter((f: Format) => input.presentFormats.has(f));
    const uncovered = rule.needs.languages ? unsupportedPresent(rule.needs.languages, input.presentFormats) : [];
    if (presentDeclared.length === 0 && uncovered.length > 0) {
      return {
        ruleId: rule.id,
        analyzer: group,
        state: 'unsupported',
        count: 0,
        uncoveredLanguages: uncovered,
        reason: `${uncovered.join(', ')} file(s) present; this rule does not cover ${uncovered.join(', ')} yet, so they were not examined`,
      } as RuleCoverage;
    }
    if (presentDeclared.length === 0) {
      return {
        ruleId: rule.id,
        analyzer: group,
        state: 'notApplicable',
        count: 0,
        reason: `no file of a declared format present (declares: ${declared.join(', ')})`,
      } as RuleCoverage;
    }

    // Servability is per reading arm: a rule runs on a present format when that
    // format's arm can be served — `import-specifiers` in the TypeScript arm
    // does not stop the Go arm running on a Go-only tree.
    // A needs object built without per-language arms (a hand-assembled rule)
    // is one arm over all its formats and facts.
    const arms = rule.needs.languages
      ? readingArms(rule.needs.languages)
      : [{ formats: declared, reads: rule.needs.facts as readonly FactKind[] }];
    const presentArms = arms
      .map((arm) => ({ reads: arm.reads, present: arm.formats.filter((f) => input.presentFormats.has(f)) }))
      .filter((arm) => arm.present.length > 0);
    const blocked = presentArms.map((arm) => ({
      present: arm.present,
      unservable: arm.reads.filter((fact) => !servable(fact, arm.present)),
    }));
    if (blocked.length > 0 && blocked.every((arm) => arm.unservable.length > 0)) {
      return {
        ruleId: rule.id,
        analyzer: group,
        state: 'cannot-fire',
        count: 0,
        reason: blocked
          .map((arm) => `fact(s) ${arm.unservable.join(', ')} have no producer for declared format(s) ${arm.present.join(', ')}`)
          .join('; '),
      } as RuleCoverage;
    }

    const incomplete = incompleteReason(presentArms.flatMap((arm) => arm.reads), input.incompleteFacts)
      ?? unjudgedReason(rule.id, input.unjudgedSites);
    if (incomplete) {
      return { ruleId: rule.id, analyzer: group, state: 'incomplete', count: 0, reason: incomplete } as RuleCoverage;
    }

    // Clean over what it covers; a present language it does not cover yet is
    // named, so "clean" never reads as covering those files too.
    if (uncovered.length > 0) {
      return {
        ruleId: rule.id,
        analyzer: group,
        state: 'clean',
        count: 0,
        uncoveredLanguages: uncovered,
        reason: `clean on the files it covers; the ${uncovered.join(', ')} file(s) present are not covered yet`,
      } as RuleCoverage;
    }
    return { ruleId: rule.id, analyzer: group, state: 'clean', count: 0 } as RuleCoverage;
  });
}

/**
 * The present languages a rule declares `unsupported`: files it was not able to
 * examine, as distinct from a language whose concept does not apply.
 *
 * @param languages - The rule's per-language coverage.
 * @param presentFormats - Formats present in the run.
 * @returns The unsupported languages with a present file, in declaration order.
 */
export function unsupportedPresent(languages: LanguageCoverageShape, presentFormats: ReadonlySet<Format>): SourceLanguage[] {
  return (Object.keys(LANGUAGE_FORMATS) as SourceLanguage[]).filter((lang) =>
    'unsupported' in armFor(languages, lang)
    && (LANGUAGE_FORMATS[lang] as readonly Format[]).some((f) => presentFormats.has(f)));
}

/**
 * The languages some enabled rule declares `unsupported`: a file in one of
 * them was examined by only part of the rule set.
 *
 * @param rules - The rules in scope.
 * @param enabledRules - The enabled subset; undefined means every rule.
 * @returns The languages, possibly empty.
 */
export function languagesPartlyCovered(
  rules: readonly { readonly id: string; readonly needs: { readonly languages?: LanguageCoverageShape } }[],
  enabledRules?: ReadonlySet<string>,
): Set<SourceLanguage> {
  const out = new Set<SourceLanguage>();
  for (const rule of rules) {
    if (enabledRules && !enabledRules.has(rule.id)) continue;
    const languages = rule.needs.languages;
    if (!languages) continue;
    for (const lang of Object.keys(LANGUAGE_FORMATS) as SourceLanguage[]) {
      if ('unsupported' in armFor(languages, lang)) out.add(lang);
    }
  }
  return out;
}

/**
 * Analyzers that examined nothing: every rule in the group is `unsupported` or
 * `notApplicable`, and at least one is `unsupported`. Such a group did not run
 * on the files present; reporting it as having run would read as clean.
 *
 * @param coverage - The run's per-rule coverage.
 * @returns Analyzer name → the notRun reason naming the uncovered languages.
 */
export function analyzersNotRunForLanguage(coverage: readonly RuleCoverage[]): Map<string, string> {
  const byGroup = new Map<string, RuleCoverage[]>();
  for (const c of coverage) pushTo(byGroup, c.analyzer, c);
  const out = new Map<string, string>();
  for (const [group, rules] of byGroup) {
    if (!rules.every((c) => c.state === 'unsupported' || c.state === 'notApplicable')) continue;
    const unsupported = rules.filter((c) => c.state === 'unsupported');
    if (unsupported.length === 0) continue;
    const languages = new Set(unsupported.flatMap((c) => c.uncoveredLanguages ?? []));
    out.set(group, `no rule in ${group} covers ${[...languages].join(', ')} yet; the ${[...languages].join(', ')} file(s) present were not examined`);
  }
  return out;
}

/**
 * The query sites a rule could not judge, as a coverage reason; null when none.
 *
 * @param ruleId - The rule.
 * @param unjudgedSites - Rule id → sites with a receiver never proven a handle.
 * @returns The reason, or null.
 */
function unjudgedReason(ruleId: string, unjudgedSites: CoverageInput['unjudgedSites']): string | null {
  const entry = unjudgedSites?.get(ruleId);
  if (!entry || entry.count === 0) return null;
  const why = [...entry.causes].map(([cause, n]) => (entry.causes.size > 1 ? `${n} ${causeText(cause)}` : causeText(cause)));
  return `${entry.count} query site(s) not judged: ${why.join('; ')} (see cannot-fire diagnostics)`;
}

/** What each cannot-fire cause means for the site it left unjudged. */
const CAUSE_TEXT: Readonly<Record<string, string>> = {
  'unproven-receiver': 'receiver not proven a database handle',
  'unresolved-import': 'database import not resolved',
  'parse-failure': 'SQL statement could not be parsed',
  'dialect-undetermined': 'SQL dialect undetermined and the statement did not parse under the default grammar',
  [UNPARSED_STATEMENT_CAUSE]: 'a statement naming the table could not be parsed',
  [UNPARSED_DDL_CAUSE]: 'the CREATE TABLE declaring the table could not be parsed',
};

function causeText(cause: string): string {
  return CAUSE_TEXT[cause] ?? cause;
}

/**
 * The first of `facts` missing for some file, as a coverage reason; null when
 * every one is complete.
 *
 * @param facts - The facts a rule reads.
 * @param incompleteFacts - Fact kind → files whose fact is incomplete.
 * @returns The reason, or null.
 */
function incompleteReason(
  facts: readonly FactKind[],
  incompleteFacts: CoverageInput['incompleteFacts'],
): string | null {
  for (const fact of new Set(facts)) {
    const files = incompleteFacts?.get(fact);
    if (!files || files.size === 0) continue;
    return files.size === 1
      ? `fact "${fact}" incomplete: ${[...files][0]}`
      : `fact "${fact}" incomplete for ${files.size} file(s)`;
  }
  return null;
}

/**
 * The formats present in a discovered file list, for feeding {@link CoverageInput}.
 * A path whose extension declares no format (`.toml`, `.prisma`) contributes
 * nothing — it is not a TypeScript file, so it cannot make a TypeScript rule
 * applicable.
 *
 * @param filePaths - The discovered file paths.
 * @returns The set of formats those paths declare.
 */
export function presentFormatsOf(filePaths: readonly string[]): ReadonlySet<Format> {
  const present = new Set<Format>();
  for (const p of filePaths) {
    const format = coverageFormatFor(p);
    if (format) present.add(format);
  }
  return present;
}
