/**
 * Fake effects for the plugin hooks (`plugin/scripts/hook.mjs`): the hook logic
 * runs in the test's own process, against the overlay filesystem, with every
 * process it would start answered by a canned program.
 *
 *   const h = fakeHookDeps({ env: { XDG_CACHE_HOME: cache }, programs: { npm: exits(0) } });
 *   const hook = createHook(h.deps);
 *   hook.resolveCodeAudit();     // → ['…/node_modules/.bin/code-audit']
 *   h.calls                       // every spawn, in order
 */
import * as fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

/** The real plugin's scripts dir (where hook.mjs lives). */
export const PLUGIN_SCRIPTS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'plugin', 'scripts');

export interface ProgramResult {
  status: number | null;
  stdout?: string;
  stderr?: string;
}

/** A fake executable: gets its argv tail and spawn options, returns its result. */
export type FakeProgram = (args: string[], opts: { input?: string; env?: Record<string, string | undefined> }) => ProgramResult;

/** A program that reports `version` for `--version` (nothing when null) and exits 0. */
export function reportsVersion(version: string | null): FakeProgram {
  return (args) => ({ status: 0, stdout: args.includes('--version') && version !== null ? `${version}\n` : '' });
}

/** A program that prints `stdout` and exits `status`. */
export function exits(status: number, stdout = '', stderr = ''): FakeProgram {
  return () => ({ status, stdout, stderr });
}

export interface SpawnCall {
  cmd: string;
  args: string[];
  input?: string;
  env?: Record<string, string | undefined>;
  detached: boolean;
}

export interface FakeHookOptions {
  /** The hook's environment (nothing from the real process env leaks in). */
  env?: Record<string, string | undefined>;
  /** Where hook.mjs "lives" — decides the self-located plugin root. */
  scriptDir?: string;
  cwd?: string;
  stdin?: string;
  now?: Date;
  /** Fake executables, keyed by the command name or absolute path spawned. */
  programs?: Record<string, FakeProgram>;
}

/**
 * Build a deps object for `createHook` plus recorders.
 * @returns `deps`, every spawn in `calls`, and the captured stdout/stderr.
 */
export function fakeHookDeps(opts: FakeHookOptions = {}) {
  const calls: SpawnCall[] = [];
  let stdout = '';
  let stderr = '';
  const programs = opts.programs ?? {};
  const run = (cmd: string, args: string[], o: { input?: string; env?: Record<string, string | undefined> }, detached: boolean) => {
    calls.push({ cmd, args, input: o?.input, env: o?.env, detached });
    const program = programs[cmd];
    if (!program) return { status: null, stdout: '', stderr: '', error: Object.assign(new Error(`spawnSync ${cmd} ENOENT`), { code: 'ENOENT' }) };
    const r = program(args, o ?? {});
    return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  };
  const deps = {
    env: { HOME: '/hermetic-home', PATH: '/hermetic-bin', ...(opts.env ?? {}) },
    scriptDir: opts.scriptDir ?? PLUGIN_SCRIPTS_DIR,
    cwd: () => opts.cwd ?? '/hermetic-cwd',
    now: () => opts.now ?? new Date('2026-12-18T12:00:00.000Z'),
    homedir: () => '/hermetic-home',
    readStdin: () => opts.stdin ?? '',
    writeStdout: (s: string) => void (stdout += s),
    writeStderr: (s: string) => void (stderr += s),
    fs,
    spawnSync: (cmd: string, args: string[], o: { input?: string; env?: Record<string, string | undefined> }) => run(cmd, args, o, false),
    spawnDetached: (cmd: string, args: string[], o: { env?: Record<string, string | undefined> }) => void run(cmd, args, o, true),
  };
  return {
    deps,
    calls,
    stdout: () => stdout,
    stderr: () => stderr,
  };
}
