/**
 * Language coverage — every rule takes an explicit, compiler-checked position
 * on every source language.
 *
 * Before this module a rule listed the formats it read (`needs.formats`), and a
 * language was supported only if someone remembered to add it. Nothing noticed
 * when TypeScript gained a rule and Go did not: on a 1,441-file Go backend,
 * `function-length`, the duplication rules and the documentation rules all
 * reported zero because they never ran, and the coverage panel called them
 * applicable because TypeScript was present.
 *
 * Now a rule declares one arm per source language:
 *
 *   - `{ reads: [...facts] }` — the rule runs on that language. Every fact named
 *     must actually be produced for that language (a file fact supplied by every
 *     format of the language, or a corpus fact all of whose inputs are). Naming a
 *     fact with no producer for the language is a type error.
 *   - `{ inapplicable: reason }` — the concept does not exist in that language.
 *     The reason comes from the closed {@link InapplicableReason} vocabulary, so
 *     "not done yet" cannot be written as "not applicable".
 *   - `{ unsupported: true }` — only for a {@link PartialLanguage}: the language
 *     is advertised as partial, and the gap is reported as partial coverage.
 *     It is also what a partial language's arm means when a rule leaves it out
 *     ({@link armFor}), so a new language joins without touching every rule.
 *
 * A {@link ParityLanguage} arm can only be `reads` or `inapplicable`, so a rule
 * added for TypeScript without a Go position fails `tsc`.
 *
 * {@link declareNeeds} derives the rule's `formats` and `facts` from the arms,
 * so the two can never disagree (there is no second list to forget).
 */

import type { CORPUS_PRODUCERS } from './producers.js';
import type { FactKind, FileFactKind, SupplyingFormats } from './types.js';
import type { Format } from '../facts/format.js';

// ── Languages ──────────────────────────────────────────────────────────────────

/** The formats each source language spans. */
export const LANGUAGE_FORMATS = {
  typescript: ['typescript', 'tsx', 'javascript'],
  go: ['go'],
  lua: ['lua'],
  toy: ['toy'],
} as const satisfies Record<string, readonly Format[]>;

/** A source language: a family of formats a rule is written against. */
export type SourceLanguage = keyof typeof LANGUAGE_FORMATS;

/** Languages at full parity: every rule must run on them or say why it can't. */
export type ParityLanguage = 'typescript' | 'go';

/** Languages advertised as partial: a rule may leave them `unsupported`. */
export type PartialLanguage = Exclude<SourceLanguage, ParityLanguage>;

/** Formats that are not a source language (stylesheets, data, markup). */
export type NonCodeFormat = Exclude<Format, (typeof LANGUAGE_FORMATS)[SourceLanguage][number]>;

type FormatsOf<L extends SourceLanguage> = (typeof LANGUAGE_FORMATS)[L][number];

// ── Why a rule cannot apply ──────────────────────────────────────────────────────

/**
 * The closed vocabulary of reasons a rule's concept does not exist in a
 * language. Each reason is a property of the language, never of our progress:
 * there is deliberately no "not implemented" member.
 */
export const INAPPLICABLE_REASONS = {
  'react-jsx': 'the concept is a React/JSX construct (components, hooks, props, elements)',
  'stylesheet-mechanism': 'the concept is a styling mechanism (class names, inline styles, design tokens) the language does not have',
  'jsdoc-tag': 'the concept is a per-parameter or per-return JSDoc tag; the language documents a symbol with one comment, not tags',
  'es-module-syntax': 'the concept is an ECMAScript module form (export shape, import syntax, require())',
  'compiler-rejects': "the language's compiler already rejects the defect, so it cannot reach a file",
  'goroutines-and-channels': 'the concept is Go concurrency (goroutines, channels, sync primitives)',
  'go-toolchain-convention': 'the concept is a gofmt/goimports/Go toolchain convention',
  'class-inheritance': 'the concept needs class inheritance (extends, overriding), which the language does not have',
  'no-switch-statement': 'the concept is a switch statement, which the language does not have',
  'error-return-values': 'the concept is an error returned as a value and then ignored; the language signals errors by throwing, not by returning them',
  'reads-non-code-files': 'the rule reads data or stylesheet files (JSON, CSS, SQL), not source in any language',
  'no-debugger-statement': 'the language has no debugger statement; a breakpoint is set in the debugger, not written in the source',
  'no-catch-clause': 'the language has no try/catch; an error is a returned value (Go) or a pcall result (Lua), not a caught exception',
  'branch-is-the-assertion': "the language's test idiom asserts by branching (`if got != want { t.Fatalf(...) }`); it has no assertion call that could sit under a guard",
  'no-module-mocking': 'the language cannot replace an imported package at run time; a test double is passed in through an interface, so a test cannot swap out the module it tests',
  'no-promise-values': 'the language has no promise value; concurrent work is started explicitly (`go f()`), so no call can leave a promise unhandled',
  'case-is-visibility': "the language makes an identifier's case its visibility (exported vs unexported), so casing is not a style choice",
} as const;

/** A reason a rule's concept does not exist in a language. */
export type InapplicableReason = keyof typeof INAPPLICABLE_REASONS;

// ── Which facts a language can read ──────────────────────────────────────────────

/** File facts produced for every format of language `L`. */
/** File facts available to language L: those every one of L's formats
 *  produces, plus those produced from non-code files (SQL migrations, JSON,
 *  stylesheets), which belong to the project rather than to one language. */
type FileFactsOf<L extends SourceLanguage> = {
  [K in FileFactKind]: [FormatsOf<L>] extends [SupplyingFormats[K]]
    ? K
    : [Extract<SupplyingFormats[K], NonCodeFormat>] extends [never] ? never : K;
}[FileFactKind];

type CorpusProducers = typeof CORPUS_PRODUCERS;
type AllInputs<K extends keyof CorpusProducers> =
  CorpusProducers[K] extends { needs: readonly (infer N)[] } ? N : never;

/** Every input named in any language's half (see CorpusProcessor.languageInputs). */
type HalfInputs<K extends keyof CorpusProducers> =
  CorpusProducers[K] extends { languageInputs: infer LI }
    ? { [L in keyof LI]: LI[L] extends readonly (infer F)[] ? F : never }[keyof LI]
    : never;

/** Never produced: the requirement for a language with no half of the fact. */
type Unavailable = '(no input for this language)';

/** What language L needs for corpus fact K: the shared inputs plus L's half. */
type CorpusInputs<K extends keyof CorpusProducers, L extends SourceLanguage> =
  | Exclude<AllInputs<K>, HalfInputs<K>>
  | (CorpusProducers[K] extends { languageInputs: infer LI }
      ? L extends keyof LI
        ? LI[L] extends readonly (infer F)[] ? F : never
        : Unavailable
      : never);

/** One closure step: corpus facts all of whose inputs are already available. */
type Close<A, L extends SourceLanguage> = A | {
  [K in keyof CorpusProducers]: [Exclude<CorpusInputs<K, L>, A>] extends [never] ? K : never;
}[keyof CorpusProducers];

/**
 * Every fact readable for language `L`: its file facts, then each corpus fact
 * whose inputs are all readable (closed to the producer graph's depth).
 */
export type FactsFor<L extends SourceLanguage> = Close<Close<Close<Close<Close<FileFactsOf<L>, L>, L>, L>, L>, L>;

// ── Arms ──────────────────────────────────────────────────────────────────

/** The rule runs on the language, reading these facts. */
export type Reads<L extends SourceLanguage> = { readonly reads: readonly FactsFor<L>[] };
/** The rule's concept does not exist in the language. */
export type Inapplicable = { readonly inapplicable: InapplicableReason };
/** A partial language the rule does not yet cover; reported as partial coverage. */
export type Unsupported = { readonly unsupported: true };

/** The concept is checked for this language by another registered rule (the
 *  two are the same concept under two IDs, e.g. TypeScript's
 *  `solid/liskov-substitution` and Go's `liskov-substitution`). The named rule
 *  must exist and must `reads` this language; registry.spec.ts enforces both,
 *  so this can never become a silent opt-out. */
export type CoveredBy = { readonly coveredBy: string; readonly because: string };

/** The position a rule takes on language `L`. */
export type LanguageArm<L extends SourceLanguage> = L extends ParityLanguage
  ? Reads<L> | Inapplicable | CoveredBy
  : Reads<L> | Inapplicable | CoveredBy | Unsupported;

/**
 * A rule's position on every source language, plus any non-code formats it
 * reads (stylesheets, JSON, SQL) and the facts it reads from them.
 */
/** The loose shape a declaration is inferred against: any fact kind in any
 *  arm. `declareNeeds` then checks the inferred arms against LanguageCoverage,
 *  so an arm naming a fact the language does not produce errors at that arm
 *  alone, and the rule's derived facts stay intact (no cascade of errors). */
type LooseArm = { readonly reads: readonly FactKind[] } | Inapplicable | CoveredBy | Unsupported;
export type LanguageCoverageShape = { readonly [L in ParityLanguage]: LooseArm }
  & { readonly [L in PartialLanguage]?: LooseArm }
  & { readonly nonCode?: { readonly formats: readonly NonCodeFormat[]; readonly reads: readonly FactKind[] } };

/**
 * A rule's coverage: an explicit arm for every parity language, and an optional
 * arm for each partial language. A partial language a rule leaves out is
 * {@link Unsupported} (read it through {@link armFor}), reported as partial
 * coverage exactly as a written `{ unsupported: true }` is. So a new language
 * joins as partial through its own registration, and each rule opts in by
 * adding a `reads` arm; it never has to touch every rule first.
 */
export type LanguageCoverage = { readonly [L in ParityLanguage]: LanguageArm<L> }
  & { readonly [L in PartialLanguage]?: LanguageArm<L> }
  & { readonly nonCode?: { readonly formats: readonly NonCodeFormat[]; readonly reads: readonly FactKind[] } };

const UNSUPPORTED: Unsupported = { unsupported: true };

/**
 * The position a rule takes on a language: its written arm, or
 * {@link Unsupported} for a partial language it leaves out.
 *
 * @param languages The rule's per-language coverage.
 * @param lang The language asked about.
 * @returns The arm; never undefined.
 */
export function armFor(languages: LanguageCoverageShape, lang: SourceLanguage): LooseArm {
  return (languages as Partial<Record<SourceLanguage, LooseArm>>)[lang] ?? UNSUPPORTED;
}

// ── Deriving needs ────────────────────────────────────────────────────────────

type ReadingLanguages<C extends LanguageCoverageShape> = {
  [L in SourceLanguage]: C[L] extends { reads: readonly unknown[] } ? L : never;
}[SourceLanguage];

type ReadFacts<C extends LanguageCoverageShape> =
  | { [L in SourceLanguage]: C[L] extends { reads: readonly (infer F)[] } ? F : never }[SourceLanguage]
  | (C['nonCode'] extends { reads: readonly (infer F)[] } ? F : never);

type NonCodeFormats<C extends LanguageCoverageShape> =
  C['nonCode'] extends { formats: readonly (infer F)[] } ? F : never;

/** The needs a coverage declaration implies: formats and facts derived from the arms. */
export type DeclaredNeeds<C extends LanguageCoverageShape> = {
  readonly formats: readonly (FormatsOf<ReadingLanguages<C>> | NonCodeFormats<C>)[];
  readonly facts: readonly Extract<ReadFacts<C>, FactKind>[];
  readonly languages: C;
};

function isReads(arm: unknown): arm is { reads: readonly FactKind[] } {
  return typeof arm === 'object' && arm !== null && 'reads' in arm;
}

/**
 * Declare a rule's needs from its per-language coverage. The formats are the
 * formats of every language with a `reads` arm (plus `nonCode.formats`); the
 * facts are the union of every arm's `reads`. Both are derived, never listed.
 *
 * @param languages The rule's position on every language.
 * @returns The rule's needs, with formats and facts derived from the arms.
 */
export function declareNeeds<const C extends LanguageCoverageShape>(languages: C & LanguageCoverage): DeclaredNeeds<C> {
  const formats = new Set<Format>();
  const facts = new Set<FactKind>();
  for (const lang of Object.keys(LANGUAGE_FORMATS) as SourceLanguage[]) {
    const arm = armFor(languages, lang);
    if (!isReads(arm)) continue;
    for (const f of LANGUAGE_FORMATS[lang]) formats.add(f);
    for (const fact of arm.reads) facts.add(fact);
  }
  if (languages.nonCode) {
    for (const f of languages.nonCode.formats) formats.add(f);
    for (const fact of languages.nonCode.reads) facts.add(fact);
  }
  return {
    formats: [...formats],
    facts: [...facts],
    languages,
  } as unknown as DeclaredNeeds<C>;
}

/**
 * The languages a rule runs on (has a `reads` arm for).
 *
 * @param languages The rule's per-language coverage.
 * @returns The languages whose arm is `reads`.
 */
export function readingLanguages(languages: LanguageCoverage): SourceLanguage[] {
  return (Object.keys(LANGUAGE_FORMATS) as SourceLanguage[]).filter((l) => isReads(armFor(languages, l)));
}

/** One reading arm of a rule: the formats it covers and the facts it reads there. */
export interface ReadingArm {
  readonly formats: readonly Format[];
  readonly reads: readonly FactKind[];
}

/**
 * Every arm a rule reads through — one per language with a `reads` arm, plus
 * `nonCode` — each with its own facts. A rule's `needs.facts` is the union of
 * these; whether it can run on a format is decided by that format's arm alone.
 *
 * @param languages The rule's per-language coverage.
 * @returns The reading arms, languages first.
 */
export function readingArms(languages: LanguageCoverageShape): ReadingArm[] {
  const arms: ReadingArm[] = [];
  for (const lang of Object.keys(LANGUAGE_FORMATS) as SourceLanguage[]) {
    const arm = armFor(languages, lang);
    if (isReads(arm)) arms.push({ formats: LANGUAGE_FORMATS[lang], reads: arm.reads });
  }
  if (languages.nonCode) arms.push({ formats: languages.nonCode.formats, reads: languages.nonCode.reads });
  return arms;
}

/**
 * The formats whose arm reads a fact: a rule sees a shared file fact's items
 * only from the languages that declare reading it, so a language whose items
 * another fact describes (Go types, judged from `declaration-docs`) leaves its
 * items of this fact out by declaration, not by a test in the rule body.
 *
 * @param languages The rule's per-language coverage.
 * @param fact The fact being handed to the rule.
 * @returns The formats of every arm that reads the fact.
 */
export function formatsReading(languages: LanguageCoverageShape, fact: FactKind): Format[] {
  return readingArms(languages).filter((arm) => arm.reads.includes(fact)).flatMap((arm) => [...arm.formats]);
}

/**
 * The source language a format belongs to.
 *
 * @param format A file format.
 * @returns Its language, or undefined for a non-code format.
 */
export function languageOfFormat(format: Format): SourceLanguage | undefined {
  for (const lang of Object.keys(LANGUAGE_FORMATS) as SourceLanguage[]) {
    if ((LANGUAGE_FORMATS[lang] as readonly Format[]).includes(format)) return lang;
  }
  return undefined;
}
