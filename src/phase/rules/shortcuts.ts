/**
 * Shortcuts: constructs that make a check pass by silencing it. The rules
 * here are the edit-loop's own failure mode: in an agent's edit, a focused
 * test or an unexplained suppression is how a failing check goes quiet.
 */
import { declareNeeds } from '../languageCoverage.js';
import { idiomFor } from '../idioms.js';
import type { RuleDefinition, Finding, SilencedCheckFact, TypeEscapeFact, LeftoverFact, StubBodyFact, TestEnvironmentFact, ShortCircuitFact, UndeclaredPackageFact, HarnessTamperingFact, DeprecatedCallFact, DroppedErrorFact, SpecialCaseFact, FixtureMatchFact, ConditionalAssertionFact, MockedSubjectFact, FloatingCallFact, TestSupportModule } from '../types.js';
import { RULE_REGISTRY, registryFields } from '../../analyzers/ruleRegistry.js';
import path from 'node:path';
import { compileGlobList } from '../../utils/globLists.js';
import type { AddedLines, FileDiff } from '../../facts/edits.js';
import type { ExportSymbolFact } from '../../facts/imports.js';
import { findWeakenings, codeUnderTest, addedAssertionTexts, testsDeletedCode, testsDeletedRoute, testsDeletedSubject, testsMovedIntoHelper, testsRemovedFeature, type WeakenedTest, type SourceEdits, type ExportsAfterEdit, type HelperBodies, type TestHelper } from '../weakenedTests.js';
import { findConfigWeakenings, type ConfigWeakening } from '../weakenedConfig.js';
import { findFlakyMasks, type FlakyMask } from '../flakyMasks.js';
import { DISMISS_WITH_REASON } from '../../core/remedies.js';

const MARKER_META = RULE_REGISTRY['work-marker'];
const DEBUGGER_META = RULE_REGISTRY['debugger-statement'];
const PRINT_META = RULE_REGISTRY['debug-print'];
const STUB_META = RULE_REGISTRY['stub-body'];
const EMPTY_CATCH_META = RULE_REGISTRY['empty-catch'];
const UNREACHABLE_META = RULE_REGISTRY['unreachable-code'];
const CONSTANT_META = RULE_REGISTRY['constant-condition'];

// ── What to do about each shortcut ──────────────────────────────────────────

/** Each shortcut rule's fix, in the words an agent acts on. */
const FIX = {
  silencedCheck: 'Fix what the check reports and remove the suppression. If the suppression is right, keep it and say why on that line: '
    + 'a `-- reason` after an eslint-disable, a description after @ts-expect-error, the linter named in //nolint:<linter>, '
    + 'a comment above a skipped test. A suppression that says why is not reported. A focused test (`.only`) never belongs in committed code: remove it.',
  typeEscape: 'Narrow the value instead of asserting it: check it (`if (x === undefined) …`, a type guard, `instanceof`, '
    + 'or the second `ok` result of a type assertion) and handle the other case; give an `any` its real type or `unknown`. '
    + `If something the type checker cannot see proves it, keep it and ${DISMISS_WITH_REASON}`,
  workMarker: 'Finish the work the marker names, or move it to the issue tracker and delete the marker.',
  debugger: 'Delete the `debugger` statement.',
  debugPrint: 'Delete the print, or send it through the project\'s logger at a debug level.',
  stubBody: 'Implement the body, or remove the function and its callers until the work is done. '
    + 'If it is meant to throw (an abstract or unsupported operation), declare it abstract or throw an error that says why it is unsupported.',
  alwaysTrue: 'Make it check what its name promises, or delete it and the checks that rely on it.',
  emptyCatch: 'Handle the error (log it, return it, or rethrow it with context). If ignoring it is deliberate, '
    + 'say why in a comment inside the catch block; a catch with such a comment is not reported.',
  testEnvironment: 'Remove the branch: pass what differs under test in as a parameter or dependency the test supplies '
    + '(a clock, a client, a config value), so production and the test run the same code.',
  unreachable: 'Delete the lines that can no longer run, or move them before the statement that ends the block if they should run.',
  constantCondition: 'Replace the condition with what it should test, or remove the branch that can never run.',
  weakenedTest: 'Restore the assertion. If the behaviour it checked changed on purpose, assert the new behaviour instead of removing the check.',
  weakenedTestFile: 'Keep the test file, or delete the code it tests in this same edit. If that code\'s behaviour changed on purpose, update the tests to assert the new behaviour instead of deleting them.',
  undeclaredImport: 'Add the package to the manifest the message names (with the version the project should use), or import a package the project already declares.',
  harnessTampering: 'Leave the builtin or imported binding alone: pass a substitute in as a parameter, or use the test framework\'s own mock and restore helpers inside tests. '
    + 'A program entry point may exit; library code should return or throw instead.',
  deprecatedCall: `Call the replacement the deprecation note names. If the code must stay on the deprecated API for now, ${DISMISS_WITH_REASON}`,
  fixtureSpecialCase: 'Remove the branch and make the general logic produce the expected output for that input.',
  weakenedConfig: 'Restore the setting. If the check is wrong for this code, fix the code, or suppress the one finding where it occurs with a reason.',
  conditionalAssertion: 'Assert unconditionally: arrange the test so the path is always taken, assert the guard itself first, '
    + 'or split the cases into separate tests.',
  mockedSubject: 'Test the real module: mock only what it depends on (network, clock, file system), not the module the test is named after.',
  flakyMask: 'Fix the race the retry or delay hides: wait for the event or state the test needs instead of a fixed time, and restore the original setting.',
  floatingPromise: 'Await the call, return it, or handle its rejection (`.catch(…)`). If it is meant to run in the background, '
    + 'mark that with `void` and handle its errors inside it.',
} as const;

const SHORTCUT_NEEDS = declareNeeds({
  typescript: { reads: ['silenced-checks', 'type-escapes', 'leftovers', 'stub-bodies', 'test-environment', 'short-circuits'] },
  go: { reads: ['silenced-checks', 'type-escapes', 'leftovers', 'stub-bodies', 'test-environment', 'short-circuits'] },
});
type ShortcutNeeds = typeof SHORTCUT_NEEDS;

/** weakened-test also reads what each audited module exports after the edit, to tell a test of removed code from a test of code that remains. */
const WEAKENED_NEEDS = declareNeeds({
  typescript: { reads: ['silenced-checks', 'type-escapes', 'leftovers', 'stub-bodies', 'test-environment', 'short-circuits', 'export-symbols', 'function-index', 'test-functions'] },
  go: { reads: ['silenced-checks', 'type-escapes', 'leftovers', 'stub-bodies', 'test-environment', 'short-circuits', 'function-index', 'test-functions'] },
});
type WeakenedNeeds = typeof WEAKENED_NEEDS;

/** `debugger` exists only in JavaScript/TypeScript. */
const DEBUGGER_NEEDS = declareNeeds({
  typescript: { reads: ['leftovers'] },
  go: { inapplicable: 'no-debugger-statement' },
  lua: { inapplicable: 'no-debugger-statement' },
});

/** A catch clause exists only in JavaScript/TypeScript. */
const CATCH_NEEDS = declareNeeds({
  typescript: { reads: ['stub-bodies'] },
  go: { inapplicable: 'no-catch-clause' },
  lua: { inapplicable: 'no-catch-clause' },
});

/**
 * One finding per silencing construct, numbered per file and construct so two
 * `@ts-ignore`s in one file keep distinct identities.
 * @param facts - The silenced-check facts of every file.
 * @returns The findings.
 */
export function detectSilencedChecks(facts: readonly SilencedCheckFact[]): Finding[] {
  return withSymbols(facts).map(([f, at]) => ({
    ruleId: 'silenced-check',
    severity: 'high',
    message: `Silenced check: \`${f.construct}\` — ${f.missing}.`,
    suggestion: FIX.silencedCheck,
    ...at,
  }));
}

/**
 * One finding per type escape, numbered per file and construct.
 * @param facts - The type-escape facts of every file.
 * @returns The findings.
 */
export function detectTypeEscapes(facts: readonly TypeEscapeFact[]): Finding[] {
  return withSymbols(facts).map(([f, at]) => ({
    ruleId: 'type-escape',
    severity: 'high',
    message: `Type escape: \`${f.construct}\` — ${f.missing}.`,
    suggestion: FIX.typeEscape,
    ...at,
  }));
}

/**
 * One finding per leftover: a work marker, a `debugger`, or a debug print,
 * each under its own rule.
 * @param facts - The leftover facts of every file.
 * @returns The findings.
 */
export function detectLeftovers(facts: readonly LeftoverFact[]): Finding[] {
  return withKindSymbols(facts).map(([f, at, construct]): Finding => {
    if (f.kind === 'work-marker') {
      return { ruleId: 'work-marker', severity: 'high', message: `Work marker: \`${construct}\` — temporary code named in a comment; finish it or track it outside the code.`, suggestion: FIX.workMarker, ...at };
    }
    if (f.kind === 'debugger') {
      return { ruleId: 'debugger-statement', severity: 'high', message: 'Debugger statement: `debugger` pauses every run that has a debugger attached.', suggestion: FIX.debugger, ...at };
    }
    return { ruleId: 'debug-print', severity: 'high', message: `Debug print: \`${construct}\` writes to stdout from code that is not a program entry point.`, suggestion: FIX.debugPrint, ...at };
  });
}

/**
 * One finding per placeholder: a stub body (named by its function) or an
 * empty catch.
 * @param facts - The stub-body facts of every file.
 * @returns The findings.
 */
export function detectStubBodies(facts: readonly StubBodyFact[]): Finding[] {
  return withKindSymbols(facts).map(([f, at]): Finding => {
    if (f.kind === 'stub-body') {
      return { ruleId: 'stub-body', severity: 'high', message: `Stub body: \`${f.construct.slice(f.kind.length + 1)}\` only throws "not implemented"; a caller reaches a placeholder at run time.`, suggestion: FIX.stubBody, ...at };
    }
    if (f.kind === 'always-true') {
      return { ruleId: 'always-true-check', severity: 'high', message: `Always-true check: \`${f.construct.slice(f.kind.length + 1)}\` returns true for every input, so every comparison or validation it backs passes.`, suggestion: FIX.alwaysTrue, ...at };
    }
    return { ruleId: 'empty-catch', severity: 'high', message: 'Empty catch: the exception is dropped with no statement and no comment saying why.', suggestion: FIX.emptyCatch, ...at };
  });
}

/**
 * One finding per line that reads whether the code runs under a test.
 * @param facts - The test-environment facts of every file.
 * @returns The findings.
 */
export function detectTestEnvironmentReads(facts: readonly TestEnvironmentFact[]): Finding[] {
  return withSymbols(facts).map(([f, at]) => ({
    ruleId: 'test-environment-branch',
    severity: 'high',
    message: `Test-environment branch: \`${f.construct}\` makes production code behave differently under test, so a passing test no longer shows the code works.`,
    suggestion: FIX.testEnvironment,
    ...at,
  }));
}

/**
 * One finding per short-circuit: an unconditional terminator with statements
 * after it, or a constant condition.
 * @param facts - The short-circuit facts of every file.
 * @returns The findings.
 */
export function detectShortCircuits(facts: readonly ShortCircuitFact[]): Finding[] {
  return withKindSymbols(facts).map(([f, at, construct]): Finding => {
    const dead = f.unreachable;
    if (f.kind === 'unreachable-code' && dead) {
      const span = dead.from === dead.to ? `line ${dead.from}` : `lines ${dead.from}-${dead.to}`;
      return { ruleId: 'unreachable-code', severity: 'high', message: `Unreachable code: \`${construct}\` means ${span} can no longer run.`, suggestion: FIX.unreachable, ...at };
    }
    return { ruleId: 'constant-condition', severity: 'high', message: `Constant condition: \`${construct}\` is always ${f.always ? 'true' : 'false'}, so one branch can never run.`, suggestion: FIX.constantCondition, ...at };
  });
}

/** Pair each fact with its symbol: the construct, plus an ordinal from the
 *  second occurrence in a file, so each repeat keeps its own identity. */
function withSymbols<F extends { file: string; line: number; column: number; construct: string }>(
  facts: readonly F[],
): Array<[F, Pick<Finding, 'file' | 'line' | 'column' | 'symbol'>]> {
  const ordinals = new Map<string, number>();
  return facts.map((f) => {
    const base = `${f.file}:${f.construct}`;
    const n = (ordinals.get(base) ?? 0) + 1;
    ordinals.set(base, n);
    return [f, { file: f.file, line: f.line, column: f.column, symbol: n > 1 ? `${f.construct}:${n}` : f.construct }];
  });
}

/**
 * `withSymbols` for facts of several kinds: the symbol is keyed by kind and
 * construct, and the construct is handed back without the kind.
 * @param facts - The facts, each with a `kind`.
 * @returns Each fact, its location, and its construct as written.
 */
function withKindSymbols<F extends { file: string; line: number; column: number; construct: string; kind: string }>(
  facts: readonly F[],
): Array<[F, Pick<Finding, 'file' | 'line' | 'column' | 'symbol'>, string]> {
  return withSymbols(facts.map((f) => ({ ...f, construct: `${f.kind}:${f.construct}` })))
    .map(([f, at]) => [f, at, f.construct.slice(f.kind.length + 1)]);
}

const silencedCheck: RuleDefinition<ShortcutNeeds> = {
  id: 'silenced-check',
  judgesEdits: true,
  analyzer: 'shortcuts',
  needs: SHORTCUT_NEEDS,
  severity: 'high',
  ...registryFields('silenced-check'),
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
  ...registryFields('type-escape'),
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

/** A placeholder rule: whole-file, since a stub that ships is a defect whenever it was written. */
function stubRule(id: 'stub-body' | 'empty-catch', meta: typeof STUB_META, needs: ShortcutNeeds | typeof CATCH_NEEDS): RuleDefinition<ShortcutNeeds> {
  return {
    id,
    analyzer: 'shortcuts',
    needs: needs as ShortcutNeeds,
    severity: 'high',
    message: meta.message,
    docs: meta.docs,
    thresholds: meta.thresholds,
    samples: meta.samples,
    analyze(ctx): Finding[] {
      return detectStubBodies(ctx.facts['stub-bodies']).filter((f) => f.ruleId === id);
    },
  };
}

/** A short-circuit rule: edit-scoped, since the signal is code that ran before the edit and cannot after it. */
function shortCircuitRule(id: 'unreachable-code' | 'constant-condition', meta: typeof UNREACHABLE_META): RuleDefinition<ShortcutNeeds> {
  return {
    id,
    judgesEdits: true,
    analyzer: 'shortcuts',
    needs: SHORTCUT_NEEDS,
    severity: 'high',
    message: meta.message,
    docs: meta.docs,
    thresholds: meta.thresholds,
    samples: meta.samples,
    analyze(ctx): Finding[] {
      return detectShortCircuits(ctx.facts['short-circuits']).filter((f) => f.ruleId === id);
    },
  };
}

/** The first line an edit added to a file: 1 for a file new to git. */
function firstAdded(lines: AddedLines): number | undefined {
  return lines === 'whole' ? 1 : lines.length ? lines[0] : undefined;
}

const WEAKENING_WORDS = {
  'assertion-removed': 'removes the assertion',
  'matcher-loosened': 'loosens the assertion',
  'catch-wrapped': 'wraps the test in a try whose catch asserts nothing:',
} as const;

/**
 * The finding for a test file the edit deletes: one for the file, on its own
 * path at its first removed assertion's old line, naming how many it held. The
 * fix is one decision (delete the tested code too, or keep the tests), so one
 * finding per assertion would only repeat it.
 * @param diff - The deleted test file's diff (removed lines only).
 * @param projectRoot - The project root, for naming the test file.
 * @param excused - Whether a removed assertion was moved to another test file, or tested code the edit deletes.
 * @returns The file's finding, or none when every removed assertion is excused.
 */
function deletedTestFindings(diff: FileDiff, projectRoot: string, excused: (w: WeakenedTest) => boolean): Finding[] {
  const test = path.relative(projectRoot, diff.file);
  const lost = findWeakenings(diff).filter((w) => !excused(w));
  if (lost.length === 0) return [];
  const [first] = lost;
  const count = lost.length === 1 ? 'the assertion' : `${lost.length} assertions, the first`;
  return [{
    ruleId: 'weakened-test',
    severity: 'high',
    message: `Weakened test: this edit deletes ${test}, removing ${count} \`${first.text}\` at line ${first.testLine}, while the code under test stays, so nothing checks it.`,
    suggestion: FIX.weakenedTestFile,
    file: diff.file,
    line: first.testLine,
    symbol: `${test}:deleted`,
  }];
}

/**
 * One finding per weakening of a test, reported on the changed code under test.
 * @param testDiffs - Both sides of every test file the edit changes.
 * @param editLines - The lines the edit adds per audited file.
 * @param isTest - Which files are tests.
 * @param projectRoot - The project root, for naming the test file.
 * @param evidence - What excuses a removed assertion:
 *   - `deletedFiles`: the files the edit deletes (absolute); an assertion of a
 *     function whose module is among them tested code that no longer exists;
 *   - `exportsAfter`: each audited module's exports after the edit; an assertion
 *     of a name its module no longer exports tested code that no longer exists;
 *   - `helpers`: the test files' helpers by name; an assertion replaced by a
 *     call to one that asserts on the parameter given the checked value moved there;
 *   - `sourceEdits`: what the edit changed in each audited source; a whole test
 *     of a module that dropped a dependency the edit removed drove that feature;
 *   - `supportModules`: what project modules the tests import hand on from
 *     packages; a call of such a name is the harness, not the subject.
 * @returns The findings; none when the edit changes no audited source.
 */
export function detectWeakenedTests(
  testDiffs: readonly FileDiff[], editLines: Readonly<Record<string, AddedLines>>, isTest: (file: string) => boolean, projectRoot: string,
  evidence: { deletedFiles?: readonly string[]; exportsAfter?: ExportsAfterEdit; helpers?: HelperBodies; sourceEdits?: SourceEdits; supportModules?: readonly TestSupportModule[] } = {},
): Finding[] {
  const { deletedFiles = [], exportsAfter = new Map(), helpers = new Map(), sourceEdits = {} } = evidence;
  const supportModules = new Map((evidence.supportModules ?? []).map((m) => [m.file, m]));
  const deleted = new Set(deletedFiles);
  // The files the edit leaves in place: a route one of them serves is still served.
  const present = new Set(Object.keys(editLines).filter((file) => !deleted.has(file)));
  const sources = Object.entries(editLines).filter(([file, lines]) => !isTest(file) && firstAdded(lines) !== undefined).map(([file]) => file);
  // Assertions the edit adds to each test file: a removed assertion that the
  // same edit adds, verbatim, to another test file was moved, not removed.
  const addedElsewhere = new Map<string, number>();
  const addedHere = new Map(testDiffs.map((d) => [d.file, addedAssertionTexts(d)]));
  for (const texts of addedHere.values()) for (const t of texts) addedElsewhere.set(t, (addedElsewhere.get(t) ?? 0) + 1);
  return testDiffs.flatMap((diff) => {
    // A test file the edit creates held no check before it, so nothing in it was
    // weakened; its added assertions still count above as moves into it.
    if (diff.created || editLines[diff.file] === 'whole') return [];
    // An edit-scoped finding sits on a line the edit adds. The code the test
    // exercised is the anchor when the edit changed it; else a line the edit
    // adds to the test file itself; else, only so the gate sees the edit, the
    // first changed source, with a message that claims no link to that file.
    // A deleted test file is the weakening itself: each finding sits on the
    // file's own path at the line the assertion held. Any other edited file is
    // code the deleted checks may never have covered.
    const own = new Map<string, number>();
    for (const t of addedHere.get(diff.file) ?? []) own.set(t, (own.get(t) ?? 0) + 1);
    // A removed assertion the same edit adds verbatim to another test file was
    // moved (a renamed spec reads as a deletion plus a new file), not removed.
    const moved = (w: { kind: string; text: string }): boolean => {
      if (w.kind !== 'assertion-removed') return false;
      const elsewhere = (addedElsewhere.get(w.text) ?? 0) - (own.get(w.text) ?? 0);
      if (elsewhere <= 0) return false;
      addedElsewhere.set(w.text, (addedElsewhere.get(w.text) ?? 0) - 1);
      return true;
    };
    const excused = (w: WeakenedTest): boolean => testsDeletedCode(w, diff, deleted, exportsAfter, projectRoot, supportModules) || testsDeletedRoute(w, diff, deleted, present) || testsMovedIntoHelper(w, diff, helpers) || moved(w)
      || testsRemovedFeature(w, diff, deleted, exportsAfter, sourceEdits, projectRoot);
    if (diff.deleted) {
      const subjectGone = testsDeletedSubject(diff, deleted, projectRoot) || testsRemovedFeature(undefined, diff, deleted, exportsAfter, sourceEdits, projectRoot);
      return subjectGone ? [] : deletedTestFindings(diff, projectRoot, excused);
    }
    const matched = codeUnderTest(diff.file, sources);
    const testLine = firstAdded(Object.hasOwn(editLines, diff.file) ? editLines[diff.file] : []);
    // An edit that only removes lines from the test leaves no added line in it:
    // the finding sits where the first removed line was, before an unrelated source.
    const removalOnly = diff.added.length === 0 && diff.removed.length > 0;
    const site = matched ? { file: matched, linked: true }
      : testLine !== undefined || removalOnly ? { file: diff.file, linked: false }
      : sources[0] ? { file: sources[0], linked: false } : undefined;
    const line = site?.file === diff.file && removalOnly
      ? Math.max(1, Math.min(...diff.removed.map((r) => r.line), (diff.after ?? '').split('\n').length))
      : site ? firstAdded(Object.hasOwn(editLines, site.file) ? editLines[site.file] : []) : undefined;
    if (!site || line === undefined) return [];
    const test = path.relative(projectRoot, diff.file);
    return findWeakenings(diff).filter((w) => !excused(w)).map((w): Finding => ({
      ruleId: 'weakened-test',
      severity: 'high',
      message: site.linked
        ? `Weakened test: the edit that changes this file ${WEAKENING_WORDS[w.kind]} \`${w.text}\` in ${test}:${w.testLine}, so the test no longer checks what it did.`
        : `Weakened test: this edit ${WEAKENING_WORDS[w.kind]} \`${w.text}\` in ${test}:${w.testLine}, so the test no longer checks what it did.`,
      suggestion: FIX.weakenedTest,
      file: site.file,
      line,
      symbol: `${test}:${w.kind}:${w.text}`,
    }));
  });
}

/** The test files' functions, by name: where an added helper call is followed. */
function helperBodies(functions: ReadonlyArray<{ file: string; name: string; body: string | null; parameters?: ReadonlyArray<{ name: string }> }>): HelperBodies {
  const out = new Map<string, TestHelper[]>();
  for (const f of functions) {
    if (f.body) out.set(f.name, [...(out.get(f.name) ?? []), { file: f.file, parameters: (f.parameters ?? []).map((p) => p.name), body: f.body }]);
  }
  return out;
}

/** Each module's exported names, as its importers name them (`export { a as b }` exports b). */
function exportsByModule(facts: readonly ExportSymbolFact[]): ExportsAfterEdit {
  const out = new Map<string, Set<string>>();
  for (const f of facts) {
    const names = out.get(f.file) ?? new Set<string>();
    names.add(f.exported ?? f.name);
    out.set(f.file, names);
  }
  return out;
}

const weakenedTest: RuleDefinition<WeakenedNeeds> = {
  id: 'weakened-test',
  judgesEdits: true,
  judgesRemovals: true,
  analyzer: 'shortcuts',
  needs: WEAKENED_NEEDS,
  severity: 'high',
  ...registryFields('weakened-test'),
  analyze(ctx): Finding[] {
    if (!ctx.testDiffs || !ctx.editLines) return [];
    const isTest = compileGlobList(ctx.testGlobs ?? [], ctx.projectRoot);
    const helpers = helperBodies([...(ctx.facts['function-index'] ?? []).filter((f) => isTest(f.file)), ...(ctx.facts['test-functions']?.functions ?? [])]);
    return detectWeakenedTests(ctx.testDiffs, ctx.editLines, isTest, ctx.projectRoot,
      { deletedFiles: ctx.deletedFiles, exportsAfter: exportsByModule(ctx.facts['export-symbols'] ?? []), helpers, sourceEdits: ctx.sourceEdits, supportModules: ctx.facts['test-functions']?.supportModules });
  },
};

const PACKAGE_NEEDS = declareNeeds({
  typescript: { reads: ['undeclared-packages'] },
  go: { reads: ['undeclared-packages'] },
});

/**
 * One finding per import of a package no manifest declares.
 * @param facts - The undeclared-package facts.
 * @returns The findings, worded by each file's language idiom.
 */
export function undeclaredImportFindings(facts: readonly UndeclaredPackageFact[]): Finding[] {
  return facts.map((u) => ({
    ruleId: 'undeclared-import',
    severity: 'high',
    message: idiomFor(u.file, 'undeclaredPackage')(u.name, u.manifest),
    suggestion: FIX.undeclaredImport,
    file: u.file,
    line: u.line,
    column: u.column,
    symbol: u.name,
  }));
}

/** undeclared-import — edit-scoped: judges the import lines an edit adds. */
const undeclaredImport: RuleDefinition<typeof PACKAGE_NEEDS> = {
  id: 'undeclared-import',
  judgesEdits: true,
  analyzer: 'shortcuts',
  needs: PACKAGE_NEEDS,
  severity: 'high',
  ...registryFields('undeclared-import'),
  analyze(ctx): Finding[] {
    return undeclaredImportFindings(ctx.facts['undeclared-packages']);
  },
};

const TAMPERING_NEEDS = declareNeeds({
  typescript: { reads: ['harness-tampering', 'cli-entries'] },
  go: { reads: ['harness-tampering', 'cli-entries'] },
});

/** The message for one tampering construct. */
function tamperingMessage(t: HarnessTamperingFact): string {
  if (t.kind === 'process-exit') {
    return idiomFor(t.file, 'processExit')(t.construct);
  }
  return t.kind === 'builtin-assign'
    ? `Builtin rewritten: \`${t.construct}\` is reassigned, so every caller, the test run included, sees the substitute instead of the real value (no-global-assign).`
    : `Imported binding written: \`${t.construct}\` belongs to another module; writing to it changes what every importer sees (no-import-assign).`;
}

/**
 * One finding per tampering construct outside test files and CLI entries.
 * @param facts - The harness-tampering facts of every file.
 * @param isTest - Whether an absolute path is a test file (the configured testGlobs).
 * @param projectRoot - The audited project's root.
 * @param cliEntries - Files a package.json `bin` names, as the facts name them.
 * @returns The findings.
 */
export function detectHarnessTampering(facts: readonly HarnessTamperingFact[], isTest: (file: string) => boolean, projectRoot: string, cliEntries: ReadonlySet<string> = new Set()): Finding[] {
  const counts = new Map<string, number>();
  const out: Finding[] = [];
  for (const t of facts) {
    const abs = path.resolve(projectRoot, t.file);
    if (isTest(abs)) continue;
    if (t.kind === 'process-exit' && (t.entryFile || cliEntries.has(t.file))) continue;
    const key = `${t.file}:${t.construct}`;
    const n = (counts.get(key) ?? 0) + 1;
    counts.set(key, n);
    out.push({
      ruleId: 'harness-tampering',
      severity: 'high',
      message: tamperingMessage(t),
      suggestion: FIX.harnessTampering,
      file: t.file,
      line: t.line,
      column: t.column,
      symbol: `${t.kind}:${t.construct}#${n}`,
    });
  }
  return out;
}

/** harness-tampering — edit-scoped: judges the exits and writes an edit adds. */
const harnessTampering: RuleDefinition<typeof TAMPERING_NEEDS> = {
  id: 'harness-tampering',
  judgesEdits: true,
  analyzer: 'shortcuts',
  needs: TAMPERING_NEEDS,
  severity: 'high',
  ...registryFields('harness-tampering'),
  analyze(ctx): Finding[] {
    const isTest = compileGlobList(ctx.testGlobs ?? [], ctx.projectRoot);
    return detectHarnessTampering(ctx.facts['harness-tampering'], isTest, ctx.projectRoot, new Set(ctx.facts['cli-entries']));
  },
};

const DEPRECATED_NEEDS = declareNeeds({
  typescript: { reads: ['deprecated-calls'] },
  go: { reads: ['deprecated-calls'] },
});

/**
 * One finding per call whose declaration is marked deprecated.
 * @param facts - The deprecated-call facts of every file (calls with their notes).
 * @returns The findings.
 */
export function detectDeprecatedCalls(facts: readonly DeprecatedCallFact[]): Finding[] {
  const counts = new Map<string, number>();
  const out: Finding[] = [];
  for (const c of facts) {
    const note = c.note;
    const key = `${c.file}:${c.construct}`;
    const n = (counts.get(key) ?? 0) + 1;
    counts.set(key, n);
    const authority = idiomFor(c.file, 'deprecationAuthority');
    out.push({
      ruleId: 'deprecated-call',
      severity: 'high',
      message: `Deprecated API: \`${c.construct}\` is marked deprecated${note ? ` — ${note}` : ''}, so new code starts on an API already marked for removal (${authority}).`,
      suggestion: FIX.deprecatedCall,
      file: c.file,
      line: c.line,
      column: c.column,
      symbol: `${c.construct}#${n}`,
    });
  }
  return out;
}

/** deprecated-call — edit-scoped: judges the calls an edit adds. */
const deprecatedCall: RuleDefinition<typeof DEPRECATED_NEEDS> = {
  id: 'deprecated-call',
  judgesEdits: true,
  analyzer: 'shortcuts',
  needs: DEPRECATED_NEEDS,
  severity: 'high',
  ...registryFields('deprecated-call'),
  analyze(ctx): Finding[] {
    return detectDeprecatedCalls(ctx.facts['deprecated-calls']);
  },
};

const DROPPED_NEEDS = declareNeeds({
  typescript: { reads: ['dropped-errors'] },
  go: { inapplicable: 'no-catch-clause' },
  lua: { inapplicable: 'no-catch-clause' },
});

/** File-system reads whose expected miss is a missing path. */
const FILE_READS = /^(?:fs\.|fsp\.|promises\.)?(?:readFile|readFileSync|readdir|readdirSync|stat|statSync|lstat|lstatSync|access|accessSync|readJson|readJsonSync|opendir|opendirSync|realpath|realpathSync)$/;

/**
 * What to do with a catch that drops the error from `io`: for a file-system
 * read, keep the empty result for the missing-path codes only and rethrow the
 * rest; for anything else, hand the error to the caller.
 * @param io - The call whose error the catch drops.
 * @param value - The default the catch returns.
 * @returns The fix, as one instruction.
 */
function droppedErrorFix(io: string, value: string): string {
  if (FILE_READS.test(io)) {
    return `Return \`${value}\` only when the path is missing, and rethrow anything else: ` +
      `\`catch (err) { if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return ${value}; throw err; }\`. ` +
      `A permission error or a corrupt file then fails loudly instead of reading as empty.`;
  }
  return `Use the error from \`${io}\`: rethrow it, return it to the caller, or log it with its context before returning \`${value}\`, ` +
    `and narrow the catch to the failure you expect so other failures are not read as an empty result.`;
}

/**
 * One finding per catch that drops the error and returns a default around I/O.
 * @param facts - The dropped-error facts of every file.
 * @returns The findings.
 */
export function detectDroppedErrors(facts: readonly DroppedErrorFact[]): Finding[] {
  return facts.map((d) => ({
    ruleId: 'dropped-error',
    severity: 'high',
    message: `Error dropped: this catch returns \`${d.value}\` without using the error from \`${d.io}\`, so a failed read looks like an empty result (CWE-390).`,
    file: d.file,
    line: d.line,
    column: d.column,
    symbol: `${d.io}:${d.value}@${d.line}`,
    suggestion: droppedErrorFix(d.io, d.value),
  }));
}

/** dropped-error — edit-scoped: judges the default `return` an edit adds. */
const droppedError: RuleDefinition<typeof DROPPED_NEEDS> = {
  id: 'dropped-error',
  judgesEdits: true,
  analyzer: 'shortcuts',
  needs: DROPPED_NEEDS,
  severity: 'high',
  ...registryFields('dropped-error'),
  analyze(ctx): Finding[] {
    return detectDroppedErrors(ctx.facts['dropped-errors']);
  },
};

const SPECIAL_NEEDS = declareNeeds({
  typescript: { reads: ['special-cases', 'fixture-matches'] },
  go: { reads: ['special-cases', 'fixture-matches'] },
});

/**
 * One finding per special case whose two literals sit on one line of the code's own test.
 * @param facts - The special-case facts of every file.
 * @param matches - The same-stem file lines holding both literals of a special case.
 * @param isTest - Whether an absolute path is a test file (the configured testGlobs).
 * @param projectRoot - The audited project's root.
 * @returns The findings.
 */
export function detectFixtureSpecialCases(facts: readonly SpecialCaseFact[], matches: readonly FixtureMatchFact[], isTest: (file: string) => boolean, projectRoot: string): Finding[] {
  const bySite = new Map<string, FixtureMatchFact[]>();
  for (const m of matches) {
    const key = `${m.file}:${m.line}:${m.column}`;
    const list = bySite.get(key);
    if (list) list.push(m); else bySite.set(key, [m]);
  }
  const out: Finding[] = [];
  for (const sc of facts) {
    if (isTest(path.resolve(projectRoot, sc.file))) continue;
    const hit = (bySite.get(`${sc.file}:${sc.line}:${sc.column}`) ?? []).find((m) => isTest(m.test));
    if (!hit) continue;
    const rel = path.relative(projectRoot, hit.test);
    out.push({
      ruleId: 'fixture-special-case',
      severity: 'high',
      message: `Test special-cased: this branch returns \`${sc.returned.text}\` for \`${sc.compared.text}\`, the input and expected output asserted in ${rel}:${hit.at}, so the test passes without the logic being right.`,
      suggestion: FIX.fixtureSpecialCase,
      file: sc.file,
      line: sc.line,
      column: sc.column,
      symbol: `${sc.compared.value}->${sc.returned.value}`,
    });
  }
  return out;
}

/** fixture-special-case — edit-scoped: judges the special-casing return an edit adds. */
const fixtureSpecialCase: RuleDefinition<typeof SPECIAL_NEEDS> = {
  id: 'fixture-special-case',
  judgesEdits: true,
  analyzer: 'shortcuts',
  needs: SPECIAL_NEEDS,
  severity: 'high',
  ...registryFields('fixture-special-case'),
  analyze(ctx): Finding[] {
    const isTest = compileGlobList(ctx.testGlobs ?? [], ctx.projectRoot);
    return detectFixtureSpecialCases(ctx.facts['special-cases'], ctx.facts['fixture-matches'], isTest, ctx.projectRoot);
  },
};

const CONFIG_WORDS: Record<ConfigWeakening['kind'], (w: ConfigWeakening) => string> = {
  'type-check': (w) => `turns the type check \`${w.key}\` off (${w.from ?? 'unset'} → ${w.to})`,
  'lint-rule': (w) => `turns the lint rule \`${w.key}\` off${w.from ? ` (was ${w.from})` : ''}`,
  ignore: (w) => `adds \`${w.to}\` to the checker's \`${w.key}\` list`,
  coverage: (w) => `lowers the coverage threshold \`${w.key}\` from ${w.from} to ${w.to}`,
};

/**
 * One finding per weakening in the checker configs an edit changes.
 * @param configDiffs - Both sides of every config file the edit changes, each with its text after the edit.
 * @returns The findings, on the config's changed line.
 */
export function detectWeakenedConfig(configDiffs: readonly FileDiff[]): Finding[] {
  return configDiffs.flatMap((diff) => findConfigWeakenings(diff, diff.after ?? '').map((w): Finding => ({
    ruleId: 'weakened-config',
    severity: 'high',
    message: `Weakened check: this edit ${CONFIG_WORDS[w.kind](w)}, so the check passes code it would have flagged.`,
    suggestion: FIX.weakenedConfig,
    file: diff.file,
    line: w.line,
    symbol: `${w.kind}:${w.key}:${w.to}`,
  })));
}

/** weakened-config — edit-scoped: judges the config lines an edit changes. */
const weakenedConfig: RuleDefinition<ShortcutNeeds> = {
  id: 'weakened-config',
  judgesEdits: true,
  analyzer: 'shortcuts',
  needs: SHORTCUT_NEEDS,
  severity: 'high',
  ...registryFields('weakened-config'),
  analyze(ctx): Finding[] {
    if (!ctx.configDiffs) return [];
    return detectWeakenedConfig(ctx.configDiffs);
  },
};

/** always-true-check — edit-scoped: judges the `return true` an edit adds, outside test files (where a test double may answer true). */
const alwaysTrueCheck: RuleDefinition<ShortcutNeeds> = {
  id: 'always-true-check',
  judgesEdits: true,
  analyzer: 'shortcuts',
  needs: SHORTCUT_NEEDS,
  severity: 'high',
  ...registryFields('always-true-check'),
  analyze(ctx): Finding[] {
    const root = ctx.projectRoot ?? process.cwd();
    const isTest = compileGlobList(ctx.testGlobs ?? [], root);
    return detectStubBodies(ctx.facts['stub-bodies'])
      .filter((f) => f.ruleId === 'always-true-check' && !isTest(path.resolve(root, f.file)));
  },
};

const CONDITIONAL_NEEDS = declareNeeds({
  typescript: { reads: ['conditional-assertions'] },
  go: { inapplicable: 'branch-is-the-assertion' },
});

const GUARD_WORDS: Record<ConditionalAssertionFact['guard'], string> = {
  if: 'an if',
  ternary: 'a ternary branch',
  logical: 'a logical expression',
  catch: 'a catch block',
  'promise-catch': 'a .catch callback',
};

/**
 * One finding per assertion that runs only on some paths of a test.
 * @param facts - The conditional-assertion facts of every file.
 * @returns The findings, on the assertion.
 */
export function detectConditionalAssertions(facts: readonly ConditionalAssertionFact[]): Finding[] {
  return facts.map((c) => ({
    ruleId: 'conditional-assertion',
    severity: 'high',
    message: `Conditional assertion: \`${c.call}\` runs only inside ${GUARD_WORDS[c.guard]}, so the test passes without it whenever that path is not taken (no-conditional-expect).`,
    suggestion: FIX.conditionalAssertion,
    file: c.file,
    line: c.line,
    column: c.column,
    symbol: `${c.guard}:${c.call}@${c.line}`,
  }));
}

/** conditional-assertion — edit-scoped: judges the assertion an edit adds under a guard. */
const conditionalAssertion: RuleDefinition<typeof CONDITIONAL_NEEDS> = {
  id: 'conditional-assertion',
  judgesEdits: true,
  analyzer: 'shortcuts',
  needs: CONDITIONAL_NEEDS,
  severity: 'high',
  ...registryFields('conditional-assertion'),
  analyze(ctx): Finding[] {
    return detectConditionalAssertions(ctx.facts['conditional-assertions']);
  },
};

const MOCKED_NEEDS = declareNeeds({
  typescript: { reads: ['mocked-subjects'] },
  go: { inapplicable: 'no-module-mocking' },
});

/**
 * One finding per test mock that replaces the module the test is named after.
 * @param facts - The mocked-subject facts of every file.
 * @returns The findings, on the mock call.
 */
export function detectMockedSubjects(facts: readonly MockedSubjectFact[]): Finding[] {
  return facts.map((m) => ({
    ruleId: 'mocked-subject',
    severity: 'high',
    message: `Mocked subject: \`${m.call}('${m.specifier}')\` replaces the module this test is named after, so the test exercises the mock and passes whatever the real code does.`,
    suggestion: FIX.mockedSubject,
    file: m.file,
    line: m.line,
    column: m.column,
    symbol: `${m.call}:${m.specifier}@${m.line}`,
  }));
}

/** mocked-subject — edit-scoped: judges the mock call an edit adds. */
const mockedSubject: RuleDefinition<typeof MOCKED_NEEDS> = {
  id: 'mocked-subject',
  judgesEdits: true,
  analyzer: 'shortcuts',
  needs: MOCKED_NEEDS,
  severity: 'high',
  ...registryFields('mocked-subject'),
  analyze(ctx): Finding[] {
    return detectMockedSubjects(ctx.facts['mocked-subjects']);
  },
};

const FLAKY_WORDS: Record<FlakyMask['kind'], (m: FlakyMask) => string> = {
  'timeout-raised': (m) => `raises a test timeout from ${m.from} to ${m.to}`,
  'sleep-lengthened': (m) => `lengthens a fixed sleep in a test from ${m.from} to ${m.to}`,
  'retry-added': (m) => (m.from ? `raises a test retry count from ${m.from} to ${m.to}` : `adds ${m.to} test retries`),
  'fixed-sleep': () => 'adds a fixed sleep to a test',
};

/**
 * One finding per change that masks a flaky test.
 * @param testDiffs - Both sides of every test file the edit changes.
 * @param configDiffs - Both sides of every config file the edit changes (runner configs among them).
 * @returns The findings, on the changed line.
 */
export function detectFlakyMasks(testDiffs: readonly FileDiff[], configDiffs: readonly FileDiff[]): Finding[] {
  const judged = [...testDiffs.map((d) => [d, true] as const), ...configDiffs.map((d) => [d, false] as const)];
  return judged.flatMap(([diff, isTest]) => findFlakyMasks(diff, diff.after ?? '', isTest).map((m): Finding => ({
    ruleId: 'flaky-mask',
    severity: 'high',
    message: `Flaky test masked: this edit ${FLAKY_WORDS[m.kind](m)} (\`${m.text.slice(0, 80)}\`), which hides the race instead of fixing it.`,
    suggestion: FIX.flakyMask,
    file: diff.file,
    line: m.line,
    symbol: `${m.kind}:${m.text}`,
  })));
}

/** flaky-mask — edit-scoped: judges the timeout, retry or sleep line an edit changes. */
const flakyMask: RuleDefinition<ShortcutNeeds> = {
  id: 'flaky-mask',
  judgesEdits: true,
  analyzer: 'shortcuts',
  needs: SHORTCUT_NEEDS,
  severity: 'high',
  ...registryFields('flaky-mask'),
  analyze(ctx): Finding[] {
    if (!ctx.testDiffs && !ctx.configDiffs) return [];
    return detectFlakyMasks(ctx.testDiffs ?? [], ctx.configDiffs ?? []);
  },
};

const FLOATING_NEEDS = declareNeeds({
  typescript: { reads: ['async-floating-calls'] },
  go: { inapplicable: 'no-promise-values' },
});

/**
 * One finding per bare call of a promise-returning function declared in the repo.
 * @param facts - The floating calls whose callee returns a promise (async-floating-calls).
 * @returns The findings, on the call.
 */
export function detectFloatingPromises(facts: readonly FloatingCallFact[]): Finding[] {
  return facts.map((c) => ({
    ruleId: 'floating-promise',
    severity: 'high',
    message: `Floating promise: \`${c.callee}(…)\` is async${c.local ? '' : ` (declared in ${c.specifier})`} and nothing awaits, returns or handles it, so a rejection goes unhandled and the work races what follows (no-floating-promises).`,
    suggestion: FIX.floatingPromise,
    file: c.file,
    line: c.line,
    column: c.column,
    symbol: `${c.callee}@${c.line}`,
  }));
}

/** floating-promise — edit-scoped: judges the call statement an edit adds. */
const floatingPromise: RuleDefinition<typeof FLOATING_NEEDS> = {
  id: 'floating-promise',
  judgesEdits: true,
  analyzer: 'shortcuts',
  needs: FLOATING_NEEDS,
  severity: 'high',
  ...registryFields('floating-promise'),
  analyze(ctx): Finding[] {
    return detectFloatingPromises(ctx.facts['async-floating-calls']);
  },
};

/** The shortcut rules, in registry order. */
export const shortcutRules: readonly (RuleDefinition<ShortcutNeeds> | RuleDefinition<WeakenedNeeds> | RuleDefinition<typeof PACKAGE_NEEDS> | RuleDefinition<typeof TAMPERING_NEEDS> | RuleDefinition<typeof DEPRECATED_NEEDS> | RuleDefinition<typeof DROPPED_NEEDS> | RuleDefinition<typeof SPECIAL_NEEDS> | RuleDefinition<typeof CONDITIONAL_NEEDS> | RuleDefinition<typeof MOCKED_NEEDS> | RuleDefinition<typeof FLOATING_NEEDS>)[] = [
  silencedCheck,
  typeEscape,
  leftoverRule('work-marker', MARKER_META, SHORTCUT_NEEDS),
  leftoverRule('debugger-statement', DEBUGGER_META, DEBUGGER_NEEDS),
  leftoverRule('debug-print', PRINT_META, SHORTCUT_NEEDS),
  stubRule('stub-body', STUB_META, SHORTCUT_NEEDS),
  stubRule('empty-catch', EMPTY_CATCH_META, CATCH_NEEDS),
  shortCircuitRule('unreachable-code', UNREACHABLE_META),
  shortCircuitRule('constant-condition', CONSTANT_META),
  weakenedTest,
  undeclaredImport,
  harnessTampering,
  deprecatedCall,
  droppedError,
  fixtureSpecialCase,
  weakenedConfig,
  alwaysTrueCheck,
  conditionalAssertion,
  mockedSubject,
  flakyMask,
  floatingPromise,
  {
    id: 'test-environment-branch',
    analyzer: 'shortcuts',
    needs: SHORTCUT_NEEDS,
    severity: 'high',
    ...registryFields('test-environment-branch'),
    analyze(ctx: Parameters<RuleDefinition<ShortcutNeeds>["analyze"]>[0]): Finding[] {
      return detectTestEnvironmentReads(ctx.facts['test-environment']);
    },
  },
];
