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
 *   A sleep in a test double (a fake's method, a stub's function literal, a
 *   mock implementation) simulates work, and a Go sleep longer than a
 *   duration its test set earlier waits out that deadline; neither is reported.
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
  kind: 'timeout-raised' | 'sleep-lengthened' | 'retry-added' | 'fixed-sleep';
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
  if (i < 0) return undefined;
  // A longer `waitForTimeout(…)` or sleep promise is a sleep made longer, not a timeout raised.
  const kind = SLEEPS.some(([pattern]) => pattern.test(text)) ? 'sleep-lengthened' : 'timeout-raised';
  return { kind, line, text, from: String(before[i]), to: String(now[i]) };
}

/**
 * Where a `retry:`/`retries:` key in a test file sets the test runner's
 * retries: on a test or suite call's options (`it('x', { retry: 3 }, …)`), or
 * in a runner configure call (`test.describe.configure`, `vi.setConfig`).
 * Anywhere else it is a library's option the test exercises (react-query's
 * `{ mutations: { retry: 1 } }`), not a retry of the test.
 */
const RUNNER_RETRY_CONTEXT = /\b(?:it|test|describe|suite|bench)(?:\.\w+)*\s*\(|\.configure\s*\(|\bsetConfig\s*\(/;

/**
 * The line that opens the object a key on line `n` sits in, when it opens on an
 * earlier line (`it('x', {` above `  retry: 3,`); '' when the key's own line
 * opens it inside a call it makes (`setDefaultOptions({ mutations: { retry: 1 } })`).
 * An object that opens without its key line opening it is a call's options only
 * when a call's `(` directly encloses it (Prettier's `it(\n  'long name',\n  { retry: 3 },`,
 * or `}, { retry: 3 });` after a test's body): then that call's line. One in a list
 * (`[ { retries: 2 } ]`), or assigned in a function body (`const policy = { retries: 3 }`),
 * is a value the test builds, not a call's options.
 */
function objectOpener(lines: readonly string[], n: number, code: string): string {
  const own = /\{[^}]*\b(?:retry|retries)\s*:/.exec(code);
  if (own) return enclosingCall(lines, n - 1, code.slice(0, own.index));
  let depth = 0;
  for (let i = n - 2; i >= 0 && i >= n - 8; i--) {
    const text = unquoted(lines[i]);
    for (let k = text.length - 1; k >= 0; k--) {
      if (text[k] === '}') depth++;
      else if (text[k] === '{' && --depth < 0) return enclosingCall(lines, i, text.slice(0, k));
    }
  }
  return '';
}

/**
 * The line of the call whose `(` directly encloses what follows `before` on line
 * `index` (0-based), within eight lines; '' when the innermost open bracket is a
 * list's `[` or a block's or object's `{`.
 */
function enclosingCall(lines: readonly string[], index: number, before: string): string {
  let depth = 0;
  for (let i = index, text = before; i >= 0 && i >= index - 8; i--, text = unquoted(lines[i] ?? '')) {
    for (let k = text.length - 1; k >= 0; k--) {
      const ch = text[k];
      if (ch === ')' || ch === ']' || ch === '}') depth++;
      else if (ch === '(' || ch === '[' || ch === '{') {
        if (depth === 0) return ch === '(' ? text : '';
        depth--;
      }
    }
  }
  return '';
}

/**
 * A retry count added or raised, unless the line gates it on CI. In a test
 * file, an option key counts only where the runner reads it: in an object a
 * test, suite or configure call opens, on the key's line or the line that opens
 * the object (`it('x', {\n  retry: 3,`).
 */
function retryAdded(text: string, line: number, before: number[] | undefined, isTestFile: boolean, opening = ''): FlakyMask | undefined {
  const retry = RETRY.exec(text);
  if (!retry || CI_GATED.test(text)) return undefined;
  if (isTestFile && retry[3] && !RUNNER_RETRY_CONTEXT.test(`${opening} ${text}`)) return undefined;
  const count = Number(retry[2] ?? retry[4]);
  const was = before ? before[numbers(text).indexOf(count)] : undefined;
  if (count <= 0 || (was !== undefined && count <= was)) return undefined;
  return { kind: 'retry-added', line, text, from: was === undefined ? undefined : String(was), to: String(count) };
}

const GO_UNITS: Record<string, number> = { Nanosecond: 1, Microsecond: 1e3, Millisecond: 1e6, Second: 1e9, Minute: 6e10, Hour: 3.6e12 };
/** Go duration literals on a line: `time.Millisecond`, `50 * time.Millisecond`, `time.Millisecond * 50`, in nanoseconds. */
const goDurations = (text: string): number[] =>
  [...text.matchAll(/(?:([\d_.]+)\s*\*\s*)?time\.(Nanosecond|Microsecond|Millisecond|Second|Minute|Hour)\b(?:\s*\*\s*([\d_.]+))?/g)]
    .map((m) => Number((m[1] ?? m[3] ?? '1').replace(/_/g, '')) * GO_UNITS[m[2]]);

const indentOf = (s: string): number => s.slice(0, s.length - s.trimStart().length).replace(/\t/g, '    ').length;
const OPENS_FUNCTION = /\bfunc\b|=>\s*\{?\s*$|\bfunction\b/;

/** The line opening the function that encloses line `n` (1-based), found by indentation, with its line number. */
function enclosingFunction(lines: readonly string[], n: number): { text: string; line: number } | undefined {
  let depth = indentOf(lines[n - 1] ?? '');
  for (let i = n - 2; i >= 0 && depth > 0; i--) {
    const s = lines[i];
    if (!s.trim() || indentOf(s) >= depth) continue;
    if (OPENS_FUNCTION.test(s)) return { text: s, line: i + 1 };
    depth = indentOf(s);
  }
  return undefined;
}

/**
 * Whether a function is a test double's: a Go method (a fake's, with a
 * receiver) other than a suite's test or setup method or a helper of the test
 * (one taking `*testing.T`, or any method of a `…Suite`), a Go function literal
 * set as a struct field that takes no `*testing.T` (a stub's field; not a
 * goroutine, `defer` or callback literal, which runs the test's own code), or
 * a JS mock implementation. A sleep there simulates the work the
 * double stands in for (latency the test measures), not a wait in the test.
 */
function isTestDouble(opener: string): boolean {
  const method = /^\s*func\s*\([^)]*\)\s*([A-Za-z_]\w*)\s*[[(]/.exec(opener);
  if (method) return !SUITE_METHOD.test(method[1]) && !/\btesting\./.test(opener) && !/^\s*func\s*\(\s*\w*\s*\*?\s*\w*Suite\s*\)/.test(opener);
  if (/[\w\]]\s*:\s*func\s*\(/.test(opener)) return !/\btesting\./.test(opener);
  return /\b(?:vi|jest)\.fn\s*\(|\.mockImplementation(?:Once)?\s*\(|\.route\s*\(|\bintercept\s*\(|\b(?:http|rest)\.(?:get|post|put|patch|delete|all)\s*\(/.test(opener);
}

/** A test suite's own method (testify, gocheck): a test or its setup, not a fake's work. */
const SUITE_METHOD = /^(?:Test|Benchmark|Fuzz|Example|Setup|SetUp|TearDown|BeforeTest|AfterTest|HandleStats)/;

/** A check that a call never happened: `.not.toHaveBeenCalled()`, `.not.toHaveBeenCalledWith(`, `.not.toBeCalled()`, `.toHaveBeenCalledTimes(0)`. Not `.not.toHaveBeenCalledTimes(1)`, which allows two calls. */
const NEVER_CALLED = /\.not\.(?:toHaveBeenCalled|toBeCalled|toHaveBeenCalledWith|toBeCalledWith|toHaveBeenLastCalledWith|toHaveBeenNthCalledWith|lastCalledWith|nthCalledWith)\s*\(|\.(?:toHaveBeenCalledTimes|toBeCalledTimes)\s*\(\s*0\s*\)/;

/** A test assertion line, the expectation itself without `await` or a trailing `;`. */
const EXPECTATION = /^\s*(?:await\s+)?(expect\b.*?);?\s*$/;

/**
 * Whether a sleep waits before checking that something did not happen: the
 * first code line after it is a negated call matcher (`.not.toHaveBeenCalled()`), or one
 * the same test already made earlier (`waitFor(() => expect(locale).toHaveTextContent("fr"))`,
 * then later `expect(locale).toHaveTextContent("fr")`), so it can only check
 * that the state stayed. Absence cannot be polled for; a short wait before
 * such a check gives the wrong outcome a chance to show rather than hiding a race.
 */
function checksAbsence(lines: readonly string[], sleepLine: number, from: number): boolean {
  let next = sleepLine;
  while (next < lines.length && /^\s*(?:\/\/.*)?$/.test(lines[next])) next++;
  const expectation = EXPECTATION.exec(lines[next] ?? '')?.[1];
  if (!expectation) return false;
  // Only a check that something was never called: `.not.toBeInTheDocument()`
  // after a sleep waits for a spinner to go away, the race waitFor fixes.
  if (NEVER_CALLED.test(expectation)) return true;
  for (let i = from; i < sleepLine - 1; i++) if (lines[i].includes(expectation)) return true;
  return false;
}

/** A fixed sleep added to a test, with a non-zero delay and no comment giving its reason. */
function fixedSleep(text: string, line: number, file: string, lines: readonly string[]): FlakyMask | undefined {
  for (const [pattern, delay] of SLEEPS) {
    const m = pattern.exec(text);
    if (!m || delay(m) === 0) continue;
    const isGo = pattern.source.includes('time\\.Sleep');
    if (isGo && !/_test\.go$/.test(path.basename(file))) return undefined;
    if (explained(lines, line)) return undefined;
    const fn = enclosingFunction(lines, line);
    if (fn && isTestDouble(fn.text)) return undefined;
    if (!isGo && fn && checksAbsence(lines, line, fn.line)) return undefined;
    if (isGo && fn && waitsOutOwnDeadline(lines, fn.line, line, goDurations(text)[0])) return undefined;
    return { kind: 'fixed-sleep', line, text };
  }
  return undefined;
}

/** A line whose duration is a polling interval (a ticker, an `Eventually` tick), not a deadline the test set. */
const POLL_INTERVAL = /\btime\.(?:NewTicker|Tick)\s*\(|\b(?:Eventually|EventuallyWithT|EventuallyWithTf|Eventuallyf|Never|Neverf|Consistently)\s*\(/;

/**
 * The line indexes in `[from, to)` inside an `http.Client{…}` literal, gofmt's multi-line form and
 * nested braces (`Transport: &http.Transport{}`) included.
 */
function httpClientLiteralLines(lines: readonly string[], from: number, to: number): Set<number> {
  const inside = new Set<number>();
  for (let i = from; i < to; i++) {
    const code = unquoted(lines[i]);
    const open = /\bhttp\.Client\s*\{/.exec(code);
    if (!open) continue;
    let depth = 0;
    for (let k = i, text = code.slice(open.index); k < to; k++, text = unquoted(lines[k] ?? '')) {
      inside.add(k);
      for (const ch of text) depth += ch === '{' ? 1 : ch === '}' ? -1 : 0;
      if (depth <= 0) { i = k; break; }
    }
  }
  return inside;
}

/**
 * Whether a Go sleep waits out a deadline its test set: an earlier line of the
 * same function passes a shorter duration to a call (`Claim(…, time.Millisecond, …)`
 * then `time.Sleep(50 * time.Millisecond)`, or an options struct's `Config{TTL: …}`),
 * so the sleep lets that expiry pass, which is what the test is about, rather than
 * hiding a race. A client's timeout (`http.Client{Timeout: …}`) bounds its calls,
 * not an expiry. A goroutine the function starts before the sleep (`go Start(addr)`,
 * an errgroup's or WaitGroup's `g.Go(…)`) is what the sleep waits for: the race.
 */
function waitsOutOwnDeadline(lines: readonly string[], from: number, sleepLine: number, sleep: number | undefined): boolean {
  if (sleep === undefined) return false;
  // A goroutine: `go f(…)`, `go func`, or an errgroup's / WaitGroup's `g.Go(…)` handed a function:
  // a literal, a name (`g.Go(serve)`) or a call returning one (`g.Go(worker(ctx))`); not `nav.Go("/home")`.
  if (lines.slice(from, sleepLine - 1).some((l) => /^\s*go\s+[\w.]+\s*\(|^\s*go\s+func\b|\.Go\s*\(\s*(?:func\b|[A-Za-z_][\w.]*\s*[()])/.test(unquoted(l)))) return false;
  const clientLines = httpClientLiteralLines(lines, from, sleepLine - 1);
  for (let i = from; i < sleepLine - 1; i++) {
    if (/\btime\.Sleep\s*\(/.test(lines[i])) continue;
    // An http.Client's own timeout bounds its calls; it is no expiry the test waits out.
    if (clientLines.has(i)) continue;
    const poll = POLL_INTERVAL.exec(lines[i]);
    if (poll) {
      // A polling call's durations may sit on its closing line: skip to where its parentheses close.
      let depth = 0;
      for (let k = i, text = unquoted(lines[i]).slice(poll.index); k < sleepLine - 1; k++, text = unquoted(lines[k] ?? '')) {
        for (const ch of text) depth += ch === '(' ? 1 : ch === ')' ? -1 : 0;
        i = k;
        if (depth <= 0) break;
      }
      continue;
    }
    if (goDurations(unquoted(lines[i])).some((d) => d < sleep)) return true;
  }
  return false;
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
      ?? retryAdded(code, added.line, before, isTestFile, objectOpener(lines, added.line, code))
      ?? (isTestFile && !before ? fixedSleep(code, added.line, diff.file, lines) : undefined);
    if (found) out.push({ ...found, text: added.text.trim() });
  }
  return out;
}
