/**
 * Shortcuts: constructs that make a check pass by silencing it. The rules
 * here are the edit-loop's own failure mode: in an agent's edit, a focused
 * test or an unexplained suppression is how a failing check goes quiet.
 */
import { declareNeeds } from '../languageCoverage.js';
import type { RuleDefinition, Finding, SilencedCheckFact, TypeEscapeFact, LeftoverFact, StubBodyFact, TestEnvironmentFact, ShortCircuitFact, PackageImportFact, HarnessTamperingFact, ImportedCallFact, DroppedErrorFact, SpecialCaseFact, ConditionalAssertionFact, MockedSubjectFact, FloatingCallFact } from '../types.js';
import { RULE_REGISTRY } from '../../analyzers/ruleRegistry.js';
import path from 'node:path';
import { compileGlobList } from '../../utils/fileDiscovery.js';
import type { AddedLines, FileDiff } from '../../editLines.js';
import { findWeakenings, codeUnderTest, addedAssertionTexts } from '../weakenedTests.js';
import { DependencyJudge } from '../undeclaredImports.js';
import { DeprecationResolver } from '../deprecatedCalls.js';
import { nearestPackageJson } from '../../utils/installedPackage.js';
import { readFileSync, readdirSync } from 'node:fs';
import { fixtureLine } from '../fixtureSpecialCases.js';
import { findConfigWeakenings, type ConfigWeakening } from '../weakenedConfig.js';
import { findFlakyMasks, type FlakyMask } from '../flakyMasks.js';
import { AsyncExportResolver } from '../floatingPromises.js';

const META = RULE_REGISTRY['silenced-check'];
const ESCAPE_META = RULE_REGISTRY['type-escape'];
const MARKER_META = RULE_REGISTRY['work-marker'];
const DEBUGGER_META = RULE_REGISTRY['debugger-statement'];
const PRINT_META = RULE_REGISTRY['debug-print'];
const STUB_META = RULE_REGISTRY['stub-body'];
const EMPTY_CATCH_META = RULE_REGISTRY['empty-catch'];
const TEST_ENV_META = RULE_REGISTRY['test-environment-branch'];
const UNREACHABLE_META = RULE_REGISTRY['unreachable-code'];
const CONSTANT_META = RULE_REGISTRY['constant-condition'];
const WEAKENED_META = RULE_REGISTRY['weakened-test'];

const SHORTCUT_NEEDS = declareNeeds({
  typescript: { reads: ['silenced-checks', 'type-escapes', 'leftovers', 'stub-bodies', 'test-environment', 'short-circuits'] },
  go: { reads: ['silenced-checks', 'type-escapes', 'leftovers', 'stub-bodies', 'test-environment', 'short-circuits'] },
  lua: { unsupported: true },
});
type ShortcutNeeds = typeof SHORTCUT_NEEDS;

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
      return { ruleId: 'work-marker', severity: 'high', message: `Work marker: \`${construct}\` — temporary code named in a comment; finish it or track it outside the code.`, ...at };
    }
    if (f.kind === 'debugger') {
      return { ruleId: 'debugger-statement', severity: 'high', message: 'Debugger statement: `debugger` pauses every run that has a debugger attached.', ...at };
    }
    return { ruleId: 'debug-print', severity: 'high', message: `Debug print: \`${construct}\` writes to stdout from code that is not a program entry point.`, ...at };
  });
}

/**
 * One finding per placeholder: a stub body (named by its function) or an
 * empty catch.
 * @param facts - The stub-body facts of every file.
 * @returns The findings.
 */
export function detectStubBodies(facts: readonly StubBodyFact[]): Finding[] {
  return withKindSymbols(facts).map(([f, at, construct]): Finding => {
    if (f.kind === 'stub-body') {
      return { ruleId: 'stub-body', severity: 'high', message: `Stub body: \`${f.construct.slice(f.kind.length + 1)}\` only throws "not implemented"; a caller reaches a placeholder at run time.`, ...at };
    }
    if (f.kind === 'always-true') {
      return { ruleId: 'always-true-check', severity: 'high', message: `Always-true check: \`${f.construct.slice(f.kind.length + 1)}\` returns true for every input, so every comparison or validation it backs passes.`, ...at };
    }
    return { ruleId: 'empty-catch', severity: 'high', message: 'Empty catch: the exception is dropped with no statement and no comment saying why.', ...at };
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
      return { ruleId: 'unreachable-code', severity: 'high', message: `Unreachable code: \`${construct}\` means ${span} can no longer run.`, ...at };
    }
    return { ruleId: 'constant-condition', severity: 'high', message: `Constant condition: \`${construct}\` is always ${f.always ? 'true' : 'false'}, so one branch can never run.`, ...at };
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
  return lines === 'whole' ? 1 : lines.size ? Math.min(...lines) : undefined;
}

const WEAKENING_WORDS = {
  'assertion-removed': 'removes the assertion',
  'matcher-loosened': 'loosens the assertion',
  'catch-wrapped': 'wraps the test in a try whose catch asserts nothing:',
} as const;

/**
 * One finding per weakening of a test, reported on the changed code under test.
 * @param testDiffs - Both sides of every test file the edit changes.
 * @param editLines - The lines the edit adds per audited file.
 * @param isTest - Which files are tests.
 * @param projectRoot - The project root, for naming the test file.
 * @returns The findings; none when the edit changes no audited source.
 */
export function detectWeakenedTests(
  testDiffs: readonly FileDiff[], editLines: ReadonlyMap<string, AddedLines>, isTest: (file: string) => boolean, projectRoot: string,
): Finding[] {
  const sources = [...editLines].filter(([file, lines]) => !isTest(file) && firstAdded(lines) !== undefined).map(([file]) => file);
  // Assertions the edit adds to each test file: a removed assertion that the
  // same edit adds, verbatim, to another test file was moved, not removed.
  const addedElsewhere = new Map<string, number>();
  const addedHere = new Map(testDiffs.map((d) => [d.file, addedAssertionTexts(d)]));
  for (const texts of addedHere.values()) for (const t of texts) addedElsewhere.set(t, (addedElsewhere.get(t) ?? 0) + 1);
  return testDiffs.flatMap((diff) => {
    const anchor = codeUnderTest(diff.file, sources);
    const line = anchor ? firstAdded(editLines.get(anchor) ?? new Set()) : undefined;
    if (!anchor || line === undefined) return [];
    const test = path.relative(projectRoot, diff.file);
    const own = new Map<string, number>();
    for (const t of addedHere.get(diff.file) ?? []) own.set(t, (own.get(t) ?? 0) + 1);
    const moved = (w: { kind: string; text: string }): boolean => {
      if (w.kind !== 'assertion-removed') return false;
      const elsewhere = (addedElsewhere.get(w.text) ?? 0) - (own.get(w.text) ?? 0);
      if (elsewhere <= 0) return false;
      addedElsewhere.set(w.text, (addedElsewhere.get(w.text) ?? 0) - 1);
      return true;
    };
    return findWeakenings(diff).filter((w) => !moved(w)).map((w): Finding => ({
      ruleId: 'weakened-test',
      severity: 'high',
      message: `Weakened test: the edit that changes this file ${WEAKENING_WORDS[w.kind]} \`${w.text}\` in ${test}:${w.testLine}, so the test no longer checks what it did.`,
      file: anchor,
      line,
      symbol: `${test}:${w.kind}:${w.text}`,
    }));
  });
}

const weakenedTest: RuleDefinition<ShortcutNeeds> = {
  id: 'weakened-test',
  judgesEdits: true,
  analyzer: 'shortcuts',
  needs: SHORTCUT_NEEDS,
  severity: 'high',
  message: WEAKENED_META.message,
  docs: WEAKENED_META.docs,
  thresholds: WEAKENED_META.thresholds,
  samples: WEAKENED_META.samples,
  analyze(ctx): Finding[] {
    if (!ctx.testDiffs || !ctx.editLines) return [];
    return detectWeakenedTests(ctx.testDiffs, ctx.editLines, compileGlobList(ctx.testGlobs ?? [], ctx.projectRoot), ctx.projectRoot);
  },
};

const PACKAGE_NEEDS = declareNeeds({
  typescript: { reads: ['package-imports'] },
  go: { reads: ['package-imports'] },
  lua: { unsupported: true },
});
const UNDECLARED_META = RULE_REGISTRY['undeclared-import'];

/**
 * One finding per import of a package no manifest declares.
 * @param facts - The package-import facts of every file.
 * @param projectRoot - The audited project's root; fact paths resolve against it.
 * @returns The findings.
 */
export function detectUndeclaredImports(facts: readonly PackageImportFact[], projectRoot: string): Finding[] {
  const judge = new DependencyJudge();
  const out: Finding[] = [];
  for (const imp of facts) {
    const file = path.resolve(projectRoot, imp.file);
    const go = imp.language === 'go';
    const name = go ? judge.undeclaredGo(file, imp) : judge.undeclaredTs(file, imp);
    if (!name) continue;
    out.push({
      ruleId: 'undeclared-import',
      severity: 'high',
      message: go
        ? `Undeclared package: \`${name}\` is not in the standard library, this module, or any \`require\` in its go.mod, so the build cannot fetch it.`
        : `Undeclared package: \`${name}\` is imported but neither ${manifestName(file, projectRoot)} nor any package.json above it declares it, so it is missing from the manifest or does not exist.`,
      file: imp.file,
      line: imp.line,
      column: imp.column,
      symbol: name,
    });
  }
  return out;
}

/** The nearest package.json to `file`, relative to the project root when inside it. */
function manifestName(file: string, projectRoot: string): string {
  const found = nearestPackageJson(path.dirname(file));
  if (!found) return 'package.json';
  const rel = path.relative(projectRoot, found);
  return rel.startsWith('..') ? found : rel;
}

/** undeclared-import — edit-scoped: judges the import lines an edit adds. */
const undeclaredImport: RuleDefinition<typeof PACKAGE_NEEDS> = {
  id: 'undeclared-import',
  judgesEdits: true,
  analyzer: 'shortcuts',
  needs: PACKAGE_NEEDS,
  severity: 'high',
  message: UNDECLARED_META.message,
  docs: UNDECLARED_META.docs,
  thresholds: UNDECLARED_META.thresholds,
  samples: UNDECLARED_META.samples,
  analyze(ctx): Finding[] {
    return detectUndeclaredImports(ctx.facts['package-imports'], ctx.projectRoot);
  },
};

const TAMPERING_NEEDS = declareNeeds({
  typescript: { reads: ['harness-tampering'] },
  go: { reads: ['harness-tampering'] },
  lua: { unsupported: true },
});
const TAMPERING_META = RULE_REGISTRY['harness-tampering'];

/** The absolute paths a package.json `bin` names, for the manifest nearest `dir`. */
function binTargets(dir: string, cache: Map<string, ReadonlySet<string>>): ReadonlySet<string> {
  const manifest = nearestPackageJson(dir);
  if (!manifest) return new Set();
  const hit = cache.get(manifest);
  if (hit) return hit;
  const targets = new Set<string>();
  try {
    const bin = (JSON.parse(readFileSync(manifest, 'utf8')) as { bin?: unknown }).bin;
    const values = typeof bin === 'string' ? [bin] : bin && typeof bin === 'object' ? Object.values(bin) : [];
    for (const v of values) if (typeof v === 'string') targets.add(path.resolve(path.dirname(manifest), v));
  } catch {
    // an unreadable manifest names no bin
  }
  cache.set(manifest, targets);
  return targets;
}

/** The message for one tampering construct. */
function tamperingMessage(t: HarnessTamperingFact): string {
  if (t.kind === 'process-exit') {
    return t.language === 'go'
      ? `Process exit outside main: \`${t.construct}\` ends the program from a function other than main or init, so callers and tests never see the error (deep-exit).`
      : `Process exit in library code: \`${t.construct}\` ends the run from a module that is not a CLI entry, so callers and the test runner see an exit instead of the failure (n/no-process-exit).`;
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
 * @returns The findings.
 */
export function detectHarnessTampering(facts: readonly HarnessTamperingFact[], isTest: (file: string) => boolean, projectRoot: string): Finding[] {
  const bins = new Map<string, ReadonlySet<string>>();
  const counts = new Map<string, number>();
  const out: Finding[] = [];
  for (const t of facts) {
    const abs = path.resolve(projectRoot, t.file);
    if (isTest(abs)) continue;
    if (t.kind === 'process-exit' && (t.entryFile || binTargets(path.dirname(abs), bins).has(abs))) continue;
    const key = `${t.file}:${t.construct}`;
    const n = (counts.get(key) ?? 0) + 1;
    counts.set(key, n);
    out.push({
      ruleId: 'harness-tampering',
      severity: 'high',
      message: tamperingMessage(t),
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
  message: TAMPERING_META.message,
  docs: TAMPERING_META.docs,
  thresholds: TAMPERING_META.thresholds,
  samples: TAMPERING_META.samples,
  analyze(ctx): Finding[] {
    const isTest = compileGlobList(ctx.testGlobs ?? [], ctx.projectRoot);
    return detectHarnessTampering(ctx.facts['harness-tampering'], isTest, ctx.projectRoot);
  },
};

const DEPRECATED_NEEDS = declareNeeds({
  typescript: { reads: ['imported-calls'] },
  go: { reads: ['imported-calls'] },
  lua: { unsupported: true },
});
const DEPRECATED_META = RULE_REGISTRY['deprecated-call'];

/**
 * One finding per call whose declaration is marked deprecated.
 * @param facts - The imported-call facts of every file.
 * @param projectRoot - The audited project's root; fact paths resolve against it.
 * @returns The findings.
 */
export function detectDeprecatedCalls(facts: readonly ImportedCallFact[], projectRoot: string): Finding[] {
  const resolver = new DeprecationResolver();
  const counts = new Map<string, number>();
  const out: Finding[] = [];
  for (const c of facts) {
    const note = resolver.noteFor(path.resolve(projectRoot, c.file), c, c.language);
    if (note === null) continue;
    const key = `${c.file}:${c.construct}`;
    const n = (counts.get(key) ?? 0) + 1;
    counts.set(key, n);
    const authority = c.language === 'go' ? 'SA1019' : 'no-deprecated';
    out.push({
      ruleId: 'deprecated-call',
      severity: 'high',
      message: `Deprecated API: \`${c.construct}\` is marked deprecated${note ? ` — ${note}` : ''}, so new code starts on an API already marked for removal (${authority}).`,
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
  message: DEPRECATED_META.message,
  docs: DEPRECATED_META.docs,
  thresholds: DEPRECATED_META.thresholds,
  samples: DEPRECATED_META.samples,
  analyze(ctx): Finding[] {
    return detectDeprecatedCalls(ctx.facts['imported-calls'], ctx.projectRoot);
  },
};

const DROPPED_NEEDS = declareNeeds({
  typescript: { reads: ['dropped-errors'] },
  go: { inapplicable: 'no-catch-clause' },
  lua: { inapplicable: 'no-catch-clause' },
});
const DROPPED_META = RULE_REGISTRY['dropped-error'];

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
  }));
}

/** dropped-error — edit-scoped: judges the default `return` an edit adds. */
const droppedError: RuleDefinition<typeof DROPPED_NEEDS> = {
  id: 'dropped-error',
  judgesEdits: true,
  analyzer: 'shortcuts',
  needs: DROPPED_NEEDS,
  severity: 'high',
  message: DROPPED_META.message,
  docs: DROPPED_META.docs,
  thresholds: DROPPED_META.thresholds,
  samples: DROPPED_META.samples,
  analyze(ctx): Finding[] {
    return detectDroppedErrors(ctx.facts['dropped-errors']);
  },
};

const SPECIAL_NEEDS = declareNeeds({
  typescript: { reads: ['special-cases'] },
  go: { reads: ['special-cases'] },
  lua: { unsupported: true },
});
const SPECIAL_META = RULE_REGISTRY['fixture-special-case'];

/** A file name's stem without its extension and test suffix: `tax.spec.ts` → `tax`. */
const testStem = (name: string): string => name.replace(/\.[^.]+$/, '').replace(/([._]spec|[._]test)$/, '');

/** The test files of a source file: beside it or in a sibling `__tests__`, same stem, matching testGlobs. */
function testsOf(abs: string, isTest: (file: string) => boolean): string[] {
  const stem = testStem(path.basename(abs));
  const out: string[] = [];
  for (const dir of [path.dirname(abs), path.join(path.dirname(abs), '__tests__')]) {
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (candidate !== abs && testStem(name) === stem && isTest(candidate)) out.push(candidate);
    }
  }
  return out;
}

/**
 * One finding per special case whose two literals sit on one line of the code's own test.
 * @param facts - The special-case facts of every file.
 * @param isTest - Whether an absolute path is a test file (the configured testGlobs).
 * @param projectRoot - The audited project's root.
 * @returns The findings.
 */
export function detectFixtureSpecialCases(facts: readonly SpecialCaseFact[], isTest: (file: string) => boolean, projectRoot: string): Finding[] {
  const texts = new Map<string, string>();
  const read = (p: string): string => {
    if (!texts.has(p)) texts.set(p, (() => { try { return readFileSync(p, 'utf8'); } catch { return ''; } })());
    return texts.get(p) ?? '';
  };
  const out: Finding[] = [];
  for (const sc of facts) {
    const abs = path.resolve(projectRoot, sc.file);
    if (isTest(abs)) continue;
    for (const test of testsOf(abs, isTest)) {
      const at = fixtureLine(read(test), sc);
      if (at === undefined) continue;
      const rel = path.relative(projectRoot, test);
      out.push({
        ruleId: 'fixture-special-case',
        severity: 'high',
        message: `Test special-cased: this branch returns \`${sc.returned.text}\` for \`${sc.compared.text}\`, the input and expected output asserted in ${rel}:${at}, so the test passes without the logic being right.`,
        file: sc.file,
        line: sc.line,
        column: sc.column,
        symbol: `${sc.compared.value}->${sc.returned.value}`,
      });
      break;
    }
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
  message: SPECIAL_META.message,
  docs: SPECIAL_META.docs,
  thresholds: SPECIAL_META.thresholds,
  samples: SPECIAL_META.samples,
  analyze(ctx): Finding[] {
    const isTest = compileGlobList(ctx.testGlobs ?? [], ctx.projectRoot);
    return detectFixtureSpecialCases(ctx.facts['special-cases'], isTest, ctx.projectRoot);
  },
};

const CONFIG_META = RULE_REGISTRY['weakened-config'];

const CONFIG_WORDS: Record<ConfigWeakening['kind'], (w: ConfigWeakening) => string> = {
  'type-check': (w) => `turns the type check \`${w.key}\` off (${w.from ?? 'unset'} → ${w.to})`,
  'lint-rule': (w) => `turns the lint rule \`${w.key}\` off${w.from ? ` (was ${w.from})` : ''}`,
  ignore: (w) => `adds \`${w.to}\` to the checker's \`${w.key}\` list`,
  coverage: (w) => `lowers the coverage threshold \`${w.key}\` from ${w.from} to ${w.to}`,
};

/**
 * One finding per weakening in the checker configs an edit changes.
 * @param configDiffs - Both sides of every config file the edit changes.
 * @param readAfter - Reads a file's text after the edit.
 * @returns The findings, on the config's changed line.
 */
export function detectWeakenedConfig(configDiffs: readonly FileDiff[], readAfter: (file: string) => string): Finding[] {
  return configDiffs.flatMap((diff) => findConfigWeakenings(diff, readAfter(diff.file)).map((w): Finding => ({
    ruleId: 'weakened-config',
    severity: 'high',
    message: `Weakened check: this edit ${CONFIG_WORDS[w.kind](w)}, so the check passes code it would have flagged.`,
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
  message: CONFIG_META.message,
  docs: CONFIG_META.docs,
  thresholds: CONFIG_META.thresholds,
  samples: CONFIG_META.samples,
  analyze(ctx): Finding[] {
    if (!ctx.configDiffs) return [];
    return detectWeakenedConfig(ctx.configDiffs, (file) => {
      try {
        return readFileSync(file, 'utf8');
      } catch {
        return '';
      }
    });
  },
};

const ALWAYS_TRUE_META = RULE_REGISTRY['always-true-check'];

/** always-true-check — edit-scoped: judges the `return true` an edit adds, outside test files (where a test double may answer true). */
const alwaysTrueCheck: RuleDefinition<ShortcutNeeds> = {
  id: 'always-true-check',
  judgesEdits: true,
  analyzer: 'shortcuts',
  needs: SHORTCUT_NEEDS,
  severity: 'high',
  message: ALWAYS_TRUE_META.message,
  docs: ALWAYS_TRUE_META.docs,
  thresholds: ALWAYS_TRUE_META.thresholds,
  samples: ALWAYS_TRUE_META.samples,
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
  lua: { unsupported: true },
});
const CONDITIONAL_META = RULE_REGISTRY['conditional-assertion'];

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
  message: CONDITIONAL_META.message,
  docs: CONDITIONAL_META.docs,
  thresholds: CONDITIONAL_META.thresholds,
  samples: CONDITIONAL_META.samples,
  analyze(ctx): Finding[] {
    return detectConditionalAssertions(ctx.facts['conditional-assertions']);
  },
};

const MOCKED_NEEDS = declareNeeds({
  typescript: { reads: ['mocked-subjects'] },
  go: { inapplicable: 'no-module-mocking' },
  lua: { unsupported: true },
});
const MOCKED_META = RULE_REGISTRY['mocked-subject'];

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
  message: MOCKED_META.message,
  docs: MOCKED_META.docs,
  thresholds: MOCKED_META.thresholds,
  samples: MOCKED_META.samples,
  analyze(ctx): Finding[] {
    return detectMockedSubjects(ctx.facts['mocked-subjects']);
  },
};

const FLAKY_META = RULE_REGISTRY['flaky-mask'];

const FLAKY_WORDS: Record<FlakyMask['kind'], (m: FlakyMask) => string> = {
  'timeout-raised': (m) => `raises a test timeout from ${m.from} to ${m.to}`,
  'retry-added': (m) => (m.from ? `raises a test retry count from ${m.from} to ${m.to}` : `adds ${m.to} test retries`),
  'fixed-sleep': () => 'adds a fixed sleep to a test',
};

/**
 * One finding per change that masks a flaky test.
 * @param testDiffs - Both sides of every test file the edit changes.
 * @param configDiffs - Both sides of every config file the edit changes (runner configs among them).
 * @param readAfter - Reads a file's text after the edit.
 * @returns The findings, on the changed line.
 */
export function detectFlakyMasks(testDiffs: readonly FileDiff[], configDiffs: readonly FileDiff[], readAfter: (file: string) => string): Finding[] {
  const judged = [...testDiffs.map((d) => [d, true] as const), ...configDiffs.map((d) => [d, false] as const)];
  return judged.flatMap(([diff, isTest]) => findFlakyMasks(diff, readAfter(diff.file), isTest).map((m): Finding => ({
    ruleId: 'flaky-mask',
    severity: 'high',
    message: `Flaky test masked: this edit ${FLAKY_WORDS[m.kind](m)} (\`${m.text.slice(0, 80)}\`), which hides the race instead of fixing it.`,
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
  message: FLAKY_META.message,
  docs: FLAKY_META.docs,
  thresholds: FLAKY_META.thresholds,
  samples: FLAKY_META.samples,
  analyze(ctx): Finding[] {
    if (!ctx.testDiffs && !ctx.configDiffs) return [];
    return detectFlakyMasks(ctx.testDiffs ?? [], ctx.configDiffs ?? [], (file) => {
      try {
        return readFileSync(file, 'utf8');
      } catch {
        return '';
      }
    });
  },
};

const FLOATING_NEEDS = declareNeeds({
  typescript: { reads: ['floating-calls'] },
  go: { inapplicable: 'no-promise-values' },
  lua: { unsupported: true },
});
const FLOATING_META = RULE_REGISTRY['floating-promise'];

/**
 * One finding per bare call of a promise-returning function declared in the repo.
 * @param facts - The floating-call facts of every file.
 * @param projectRoot - The audited project's root, for resolving imported modules.
 * @returns The findings, on the call.
 */
export function detectFloatingPromises(facts: readonly FloatingCallFact[], projectRoot: string): Finding[] {
  const resolver = new AsyncExportResolver();
  return facts.filter((c) => resolver.isAsync(path.resolve(projectRoot, c.file), c)).map((c) => ({
    ruleId: 'floating-promise',
    severity: 'high',
    message: `Floating promise: \`${c.callee}(…)\` is async${c.local ? '' : ` (declared in ${c.specifier})`} and nothing awaits, returns or handles it, so a rejection goes unhandled and the work races what follows (no-floating-promises).`,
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
  message: FLOATING_META.message,
  docs: FLOATING_META.docs,
  thresholds: FLOATING_META.thresholds,
  samples: FLOATING_META.samples,
  analyze(ctx): Finding[] {
    return detectFloatingPromises(ctx.facts['floating-calls'], ctx.projectRoot ?? process.cwd());
  },
};

/** The shortcut rules, in registry order. */
export const shortcutRules: readonly (RuleDefinition<ShortcutNeeds> | RuleDefinition<typeof PACKAGE_NEEDS> | RuleDefinition<typeof TAMPERING_NEEDS> | RuleDefinition<typeof DEPRECATED_NEEDS> | RuleDefinition<typeof DROPPED_NEEDS> | RuleDefinition<typeof SPECIAL_NEEDS> | RuleDefinition<typeof CONDITIONAL_NEEDS> | RuleDefinition<typeof MOCKED_NEEDS> | RuleDefinition<typeof FLOATING_NEEDS>)[] = [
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
    message: TEST_ENV_META.message,
    docs: TEST_ENV_META.docs,
    thresholds: TEST_ENV_META.thresholds,
    samples: TEST_ENV_META.samples,
    analyze(ctx: Parameters<RuleDefinition<ShortcutNeeds>["analyze"]>[0]): Finding[] {
      return detectTestEnvironmentReads(ctx.facts['test-environment']);
    },
  },
];
