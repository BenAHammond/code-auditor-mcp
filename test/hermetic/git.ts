/**
 * Canned git for tests. setup.ts replaces src/git.ts's `runGit` with the
 * handler installed here; by default every call fails the way git does outside
 * a repository (exit 128), which is what a scratch fixture directory is.
 *
 * A test that needs git declares exactly what git answers:
 *
 *   fakeGit(({ args }) => {
 *     if (args[0] === 'rev-parse') return '.git\n';
 *     if (args[0] === 'diff') return 'src/a.ts\n';
 *   });
 *
 * Returning undefined from the handler means "not a git repository".
 */
import type { GitOptions } from '../../src/git.js';

export interface GitCall {
  args: readonly string[];
  cwd: string;
  input?: string;
}

export type GitHandler = (call: GitCall) => string | undefined;

/** git's error outside a repository: exit status 128, message on stderr. */
export class GitError extends Error {
  readonly status = 128;
  readonly stderr: string;
  constructor(call: GitCall) {
    super(`Command failed: git ${call.args.join(' ')}\nfatal: not a git repository (or any of the parent directories): .git`);
    this.stderr = 'fatal: not a git repository (or any of the parent directories): .git\n';
  }
}

const KEY = Symbol.for('code-auditor.hermetic.git');
interface GitState {
  handler: GitHandler | undefined;
  calls: GitCall[];
}

function state(): GitState {
  const g = globalThis as unknown as Record<symbol, GitState | undefined>;
  return (g[KEY] ??= { handler: undefined, calls: [] });
}

/**
 * Answer git calls with `handler` until the end of the current test.
 * @param handler - Maps a call to git's stdout, or undefined for "not a repository".
 */
export function fakeGit(handler: GitHandler): void {
  state().handler = handler;
}

/** Back to the default (every call: not a git repository); clears the call log. */
export function resetGit(): void {
  state().handler = undefined;
  state().calls = [];
}

/** Every git call made since the last reset, in order. */
export function gitCalls(): readonly GitCall[] {
  return state().calls;
}

/**
 * The `runGit` tests see.
 * @param args - git's arguments.
 * @param opts - Working directory and stdin.
 * @returns The canned stdout.
 */
export function fakeRunGit(args: readonly string[], opts: GitOptions): string {
  const call: GitCall = { args, cwd: opts.cwd, input: opts.input };
  state().calls.push(call);
  const out = state().handler?.(call);
  if (out === undefined) throw new GitError(call);
  return out;
}
