/**
 * The one place code-auditor runs git. Every git call goes through `runGit`, so
 * tests replace this module (test/hermetic/git.ts) with canned output instead of
 * spawning git against a scratch repository: what we test is our handling of
 * git's output, not git.
 */
import { execFileSync } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * How to run one git command: working directory, stdin text, timeout and the stdout size
 * limit.
 */
export interface GitOptions {
  /** Directory git runs in. */
  cwd: string;
  /** Text written to git's stdin (e.g. `check-attr --stdin`). */
  input?: string;
  /** Kill git after this many milliseconds. */
  timeoutMs?: number;
  /** Largest stdout accepted, in bytes (default 64 MiB). */
  maxBuffer?: number;
}

/**
 * Run git with `args` and return its stdout. Throws when git fails (non-zero
 * exit, e.g. 128 outside a repository) or is not installed.
 * @param args - git's arguments, never shell-interpreted.
 * @param opts - Working directory, stdin, timeout and buffer size.
 * @returns git's stdout as UTF-8 text.
 */
export function runGit(args: readonly string[], opts: GitOptions): string {
  const memo = runMemo.getStore();
  // A call with stdin is not a pure lookup of the repository; it always runs.
  if (!memo || opts.input !== undefined) return spawnGit(args, opts);
  const key = `${opts.cwd}\0${args.join('\0')}`;
  let answer = memo.get(key);
  if (!answer) {
    try {
      answer = { stdout: spawnGit(args, opts) };
    } catch (error) {
      answer = { error };
    }
    memo.set(key, answer);
  }
  if ('error' in answer) throw answer.error;
  return answer.stdout;
}

/** One git answer within a run: its stdout, or what it threw. */
type GitAnswer = { stdout: string } | { error: unknown };

/** The current run's git answers; absent outside a run. */
const runMemo = new AsyncLocalStorage<Map<string, GitAnswer>>();

/**
 * Run `fn` with git answers remembered for its duration. Every git call
 * code-auditor makes reads the repository, which does not change during one
 * audit, so a repeated call (an audit asked for the top level four times and
 * the untracked files three times) answers from memory instead of spawning
 * git again. Scoped to the run, not the process: a daemon or MCP server
 * serving many audits sees each one's repository afresh.
 *
 * @param fn - The run.
 * @returns What `fn` returns.
 */
export function withGitMemo<T>(fn: () => Promise<T>): Promise<T> {
  return runMemo.run(new Map(), fn);
}

function spawnGit(args: readonly string[], opts: GitOptions): string {
  return execFileSync('git', args as string[], {
    cwd: opts.cwd,
    input: opts.input,
    encoding: 'utf-8',
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: opts.timeoutMs,
    maxBuffer: opts.maxBuffer ?? 64 * 1024 * 1024,
  });
}
