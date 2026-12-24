/**
 * A test weakened in the same edit that changes the code it tests.
 *
 * Assertions are the calls each runner documents: Jest/Vitest `expect(`,
 * node:assert and chai `assert(` / `assert.<method>(`, Go's testing.T
 * `t.Error*` / `t.Fatal*` / `t.Fail*`, and testify `assert.` / `require.`.
 * A loosened matcher swaps a value check (`toEqual`, `toBe`, ...) for an
 * existence or truthiness check (`toBeDefined`, `toBeTruthy`, ...) on the same
 * subject. An added `try {` whose catch asserts nothing swallows the failure.
 *
 * Which files are tests is the project's coverage `testGlobs`. The finding is
 * reported on the changed code under test, never on the test file: a test
 * excluded from the audit by config is still read as evidence.
 */
import path from 'node:path';
import type { DiffLine, FileDiff } from '../facts/edits.js';

/** One weakening of a test file. */
export interface WeakenedTest {
  kind: 'assertion-removed' | 'matcher-loosened' | 'catch-wrapped';
  /** The test file (absolute). */
  testFile: string;
  /** The weakened line as it was (removed) or is (try added). */
  text: string;
  /** Its line in the test file, on the side it was read from. */
  testLine: number;
}

const ASSERTION = /^\s*(?:await\s+)?(?:expect(?:\.\w+)?\s*\(|assert(?:\.\w+)?\s*\(|t\.(?:Error|Errorf|Fatal|Fatalf|Fail|FailNow)\s*\(|(?:assert|require)\.\w+\s*\()/;
const VALUE_MATCHER = /\.(?:not\.)?(?:toEqual|toStrictEqual|toBe|toMatchObject|toHaveLength|toContain|toContainEqual|toHaveProperty|toMatch|toThrow)\s*\(\s*\S/;
const LOOSE_MATCHER = /\.(?:toBeDefined|toBeTruthy|toBeFalsy|not\.toBeNull|not\.toBeUndefined|toThrow)\s*\(\s*\)/;

/** The subject of an `expect(...)` line: its argument text, whitespace-free. */
function subject(text: string): string | undefined {
  const m = /expect\s*\((.*?)\)\s*\./.exec(text);
  return m?.[1].replace(/\s+/g, '');
}

const isAssertion = (l: DiffLine): boolean => ASSERTION.test(l.text);

/**
 * The assertion lines a diff adds, trimmed: what another file's removed
 * assertion is matched against to tell a move from a removal.
 * @param diff - One file's edit.
 * @returns The added assertions' text.
 */
export function addedAssertionTexts(diff: FileDiff): string[] {
  return diff.added.filter(isAssertion).map((l) => l.text.trim());
}

/** Loosened matchers: a removed value check and an added loose check on the same subject. */
function loosened(diff: FileDiff): WeakenedTest[] {
  const added = diff.added.filter((l) => LOOSE_MATCHER.test(l.text) && !VALUE_MATCHER.test(l.text));
  return diff.removed.flatMap((r) => {
    const s = VALUE_MATCHER.test(r.text) ? subject(r.text) : undefined;
    const pair = s ? added.find((a) => subject(a.text) === s) : undefined;
    return pair ? [{ kind: 'matcher-loosened' as const, testFile: diff.file, text: `${r.text.trim()} → ${pair.text.trim()}`, testLine: pair.line }] : [];
  });
}

/** Removed assertions in excess of the added ones, less those a loosening replaced. */
function removedAssertions(diff: FileDiff, loose: readonly WeakenedTest[]): WeakenedTest[] {
  const removed = diff.removed.filter(isAssertion);
  const excess = removed.length - diff.added.filter(isAssertion).length;
  if (excess <= 0 || loose.length > 0) return [];
  // An assertion whose subject an added assertion still checks was rewritten; the
  // ones nothing replaced were removed.
  const addedSubjects = new Set(diff.added.filter(isAssertion).map((a) => subject(a.text)).filter(Boolean));
  const unpaired = removed.filter((r) => !addedSubjects.has(subject(r.text)));
  const gone = unpaired.length >= excess ? unpaired.slice(0, excess) : removed.slice(-excess);
  return gone.map((r) => ({ kind: 'assertion-removed' as const, testFile: diff.file, text: r.text.trim(), testLine: r.line }));
}

/** An added `try {` whose added `catch` block asserts nothing before it closes. */
function catchWrapped(diff: FileDiff): WeakenedTest[] {
  const out: WeakenedTest[] = [];
  const lines = diff.added;
  lines.forEach((l, i) => {
    if (!/^\s*try\s*\{/.test(l.text)) return;
    const c = lines.findIndex((x, j) => j > i && /\bcatch\b/.test(x.text));
    if (c < 0) return;
    const body = lines.slice(c, c + 4);
    if (body.some(isAssertion) || body.some((x) => /\bthrow\b/.test(x.text))) return;
    out.push({ kind: 'catch-wrapped', testFile: diff.file, text: l.text.trim(), testLine: l.line });
  });
  return out;
}

/**
 * Every weakening in one test file's diff.
 * @param diff - Both sides of the test file's edit.
 * @returns The weakenings.
 */
export function findWeakenings(diff: FileDiff): WeakenedTest[] {
  const loose = loosened(diff);
  return [...loose, ...removedAssertions(diff, loose), ...catchWrapped(diff)];
}

/** A test file's name stem: `price` for `price.spec.ts`, `price_test.go`, `__tests__/price.ts`. */
function stem(file: string): string {
  return path.basename(file).replace(/\.[cm]?[jt]sx?$|\.go$/, '').replace(/(?:[._-](?:spec|test))+$/, '');
}

/**
 * The changed code a test's weakening is reported on: the changed source whose
 * name stem matches the test's, the one nearest the test when several do.
 * @param testFile - The weakened test (absolute).
 * @param sources - The changed, audited, non-test files (absolute), in order.
 * @returns The source file, or undefined when no changed source shares the test's name.
 */
export function codeUnderTest(testFile: string, sources: readonly string[]): string | undefined {
  const s = stem(testFile);
  // Same-named sources elsewhere (`index.ts`, `utils.ts`) are other code: the
  // nearest one, by shared directory depth, is the one the test exercises.
  const shared = (f: string): number => {
    const a = path.dirname(testFile).split(path.sep);
    const b = path.dirname(f).split(path.sep);
    let n = 0;
    while (n < a.length && n < b.length && a[n] === b[n]) n++;
    return n;
  };
  let best: string | undefined;
  for (const f of sources) if (stem(f) === s && (best === undefined || shared(f) > shared(best))) best = f;
  return best;
}
