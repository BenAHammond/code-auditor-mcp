/**
 * An edit that masks a flaky test instead of fixing it: a timeout raised, a
 * retry added, or a fixed sleep added to a test. Each is the documented
 * behaviour of the runner's own knob, or the lint rule that names it:
 *
 * - Retries: SonarJS S5973 (`jest.retryTimes`, Mocha `this.retries`), and the
 *   runners' `retry` / `retries` options (Vitest, Playwright). A count gated on
 *   CI (`process.env.CI ? 2 : 0`) is the documented setup and is not reported.
 * - A fixed sleep: eslint-plugin-playwright `no-wait-for-timeout`
 *   (`page.waitForTimeout`), extended to a `setTimeout` promise and Go's
 *   `time.Sleep` in a test. A zero delay (a tick flush) is not a sleep; a
 *   comment on the line or just above it is its stated reason.
 * - A raised timeout: a test call's timeout argument (`it(name, fn, 60000)`),
 *   `testTimeout`/`hookTimeout`/`timeout` options, `jest.setTimeout`,
 *   `this.timeout`, `test.setTimeout`, made larger than before. Lowered or new
 *   values are not reported; "raised" needs the value before the edit.
 *
 * Read from the edit's diff line by line: a changed line is paired with a
 * removed line of the same text once its numbers are masked.
 */
import * as path from 'node:path';
import type { FileDiff } from '../facts/edits.js';

/** One masking change. */
export interface FlakyMask {
  kind: 'timeout-raised' | 'retry-added' | 'fixed-sleep';
  line: number;
  /** The changed construct, trimmed. */
  text: string;
  from?: string;
  to?: string;
}

const NUMBER = /\d[\d_]*(\.\d+)?/g;
const numberMasked = (text: string): string => text.trim().replace(NUMBER, '#');
const numbers = (text: string): number[] => [...text.matchAll(NUMBER)].map((m) => Number(m[0].replace(/_/g, '')));

/** A quoted span on one line — a string or a one-line template — whose text is data, not code. */
const QUOTED = /(["'`])(?:\\.|(?!\1).)*\1/g;
/** The line with every quoted span emptied: a sleep or retry inside a string is text, not a runner knob. */
const unquoted = (text: string): string => text.replace(QUOTED, '""');

const TIMEOUT_CONTEXT = /timeout|setTimeout\s*\(/i;
/** A JS test or hook call's trailing timeout: `it(name, fn, 60000)` on one line, or the `}, 60000)` closing its callback. */
const TEST_CALL_END = /^\s*(?:(?:it|test|describe|beforeEach|beforeAll|afterEach|afterAll)(?:\.\w+)*\(.*|\}\s*)?,\s*\d[\d_]*\s*\)\s*;?\s*$/;
const RETRY = /\b(retryTimes|retries)\s*\(\s*(\d+)|\b(retry|retries)\s*:\s*(\d+)/;
const CI_GATED = /process\.env|\bisCI\b|\bCI\b/;
const SLEEPS: Array<[RegExp, (m: RegExpMatchArray) => number]> = [
  [/\.waitForTimeout\s*\(\s*([\d_]+)/, (m) => Number(m[1].replace(/_/g, ''))],
  [/new Promise\b.*\bsetTimeout\s*\(\s*\w+\s*,\s*([\d_]+)\s*\)/, (m) => Number(m[1].replace(/_/g, ''))],
  [/\btime\.Sleep\s*\(\s*([^)]*)\)/, (m) => (/^0\b/.test(m[1].trim()) ? 0 : 1)],
];

/** Whether line `n` (1-based) of `lines` carries or follows a comment: its stated reason. */
function explained(lines: readonly string[], n: number): boolean {
  const own = lines[n - 1] ?? '';
  const above = (lines[n - 2] ?? '').trim();
  return /\/\/|\/\*/.test(unquoted(own)) || /^(\/\/|\/\*|\*)/.test(above);
}

/** A timeout raised: the same line before the edit with a smaller number in it. */
function timeoutRaised(text: string, line: number, before: number[] | undefined, isTestFile: boolean): FlakyMask | undefined {
  const now = numbers(text);
  if (!before || before.length !== now.length || !(TIMEOUT_CONTEXT.test(text) || (isTestFile && TEST_CALL_END.test(text)))) return undefined;
  const i = now.findIndex((v, k) => v > before[k]);
  return i < 0 ? undefined : { kind: 'timeout-raised', line, text, from: String(before[i]), to: String(now[i]) };
}

/** A retry count added or raised, unless the line gates it on CI. */
function retryAdded(text: string, line: number, before: number[] | undefined): FlakyMask | undefined {
  const retry = RETRY.exec(text);
  if (!retry || CI_GATED.test(text)) return undefined;
  const count = Number(retry[2] ?? retry[4]);
  const was = before ? before[numbers(text).indexOf(count)] : undefined;
  if (count <= 0 || (was !== undefined && count <= was)) return undefined;
  return { kind: 'retry-added', line, text, from: was === undefined ? undefined : String(was), to: String(count) };
}

/** A fixed sleep added to a test, with a non-zero delay and no comment giving its reason. */
function fixedSleep(text: string, line: number, file: string, lines: readonly string[]): FlakyMask | undefined {
  for (const [pattern, delay] of SLEEPS) {
    const m = pattern.exec(text);
    if (!m || delay(m) === 0) continue;
    if (pattern.source.includes('time\\.Sleep') && !/_test\.go$/.test(path.basename(file))) return undefined;
    return explained(lines, line) ? undefined : { kind: 'fixed-sleep', line, text };
  }
  return undefined;
}

/**
 * Every masking change in one test file's or runner config's diff.
 * @param diff - The file's removed and added lines.
 * @param after - The file's text after the edit.
 * @param isTestFile - Whether the file is a test (sleeps count only there).
 * @returns The changes, in line order.
 */
export function findFlakyMasks(diff: FileDiff, after: string, isTestFile: boolean): FlakyMask[] {
  const lines = after.split('\n');
  const removedByShape = new Map(diff.removed.map((r) => [numberMasked(unquoted(r.text)), numbers(unquoted(r.text))] as const));
  const out: FlakyMask[] = [];
  for (const added of diff.added) {
    // Judged on the line's code alone; the finding quotes the line as written.
    const code = unquoted(added.text).trim();
    const before = removedByShape.get(numberMasked(code));
    // A changed value is a timeout or a retry; a new line in a test may be a sleep.
    const found = timeoutRaised(code, added.line, before, isTestFile)
      ?? retryAdded(code, added.line, before)
      ?? (isTestFile && !before ? fixedSleep(code, added.line, diff.file, lines) : undefined);
    if (found) out.push({ ...found, text: added.text.trim() });
  }
  return out;
}
