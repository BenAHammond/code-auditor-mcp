/**
 * Shortcuts: constructs that make a check pass by silencing it. The rules
 * here are the edit-loop's own failure mode: in an agent's edit, a focused
 * test or an unexplained suppression is how a failing check goes quiet.
 */
import { declareNeeds } from '../languageCoverage.js';
import type { RuleDefinition, Finding, SilencedCheckFact, TypeEscapeFact, LeftoverFact, StubBodyFact, TestEnvironmentFact, ShortCircuitFact, PackageImportFact } from '../types.js';
import { RULE_REGISTRY } from '../../analyzers/ruleRegistry.js';
import path from 'node:path';
import { compileGlobList } from '../../utils/fileDiscovery.js';
import type { AddedLines, FileDiff } from '../../editLines.js';
import { findWeakenings, codeUnderTest } from '../weakenedTests.js';
import { DependencyJudge } from '../undeclaredImports.js';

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
  return testDiffs.flatMap((diff) => {
    const anchor = codeUnderTest(diff.file, sources);
    const line = anchor ? firstAdded(editLines.get(anchor) ?? new Set()) : undefined;
    if (!anchor || line === undefined) return [];
    const test = path.relative(projectRoot, diff.file);
    return findWeakenings(diff).map((w): Finding => ({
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
        : `Undeclared package: \`${name}\` is imported but no package.json from here to the root declares it, so it is missing from the manifest or does not exist.`,
      file: imp.file,
      line: imp.line,
      column: imp.column,
      symbol: name,
    });
  }
  return out;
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

/** The shortcut rules, in registry order. */
export const shortcutRules: readonly (RuleDefinition<ShortcutNeeds> | RuleDefinition<typeof PACKAGE_NEEDS>)[] = [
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
