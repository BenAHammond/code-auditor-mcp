/**
 * The one place code-auditor runs git. Every git call goes through `runGit`, so
 * tests replace this module (test/hermetic/git.ts) with canned output instead of
 * spawning git against a scratch repository: what we test is our handling of
 * git's output, not git.
 */
import { execFileSync } from 'node:child_process';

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
  return execFileSync('git', args as string[], {
    cwd: opts.cwd,
    input: opts.input,
    encoding: 'utf-8',
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: opts.timeoutMs,
    maxBuffer: opts.maxBuffer ?? 64 * 1024 * 1024,
  });
}
