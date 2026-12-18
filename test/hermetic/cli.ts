/**
 * Run the `code-audit` CLI in the test's own process, against the overlay
 * filesystem: no subprocess, no build, no disk.
 *
 * Each call loads a fresh copy of src/cli.ts (commander keeps option state on
 * its module-level program), with `process.cwd()`, `process.env`,
 * `process.stdin`, `process.exit` and stdout/stderr swapped for the call.
 * `process.exit(n)` throws to unwind the action; the FIRST code is the exit
 * code, since a real exit ends the process there and actions often wrap their
 * body in `catch → exit(1)`.
 */
import { vi } from 'vitest';
import { Readable } from 'node:stream';

export interface CliResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface CliOptions {
  cwd: string;
  env?: Record<string, string | undefined>;
  stdin?: string;
}

class ExitSignal extends Error {
  constructor(readonly code: number) {
    super(`process.exit(${code})`);
  }
}

/** Split a shell-style argument string (double/single quotes, no escapes). */
export function splitArgs(args: string): string[] {
  return [...args.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);
}

/**
 * Run the CLI with `args` (a string is split shell-style).
 * @param args - The arguments after `code-audit`.
 * @param opts - cwd, env overrides, and stdin text.
 * @returns stdout, stderr and the exit code.
 */
export async function runCliInProcess(args: string | string[], opts: CliOptions): Promise<CliResult> {
  const argv = typeof args === 'string' ? splitArgs(args) : args;
  let stdout = '';
  let stderr = '';
  let exitCode: number | undefined;

  const savedEnv = { ...process.env };
  const savedStdin = Object.getOwnPropertyDescriptor(process, 'stdin');
  const savedExitCode = process.exitCode;
  for (const [k, v] of Object.entries(opts.env ?? {})) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const spies = [
    vi.spyOn(process, 'cwd').mockReturnValue(opts.cwd),
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      if (exitCode === undefined) exitCode = code ?? 0;
      throw new ExitSignal(code ?? 0);
    }) as never),
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
      stdout += String(chunk);
      return true;
    }) as never),
    vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown) => {
      stderr += String(chunk);
      return true;
    }) as never),
    vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void (stdout += a.map(String).join(' ') + '\n')),
    vi.spyOn(console, 'info').mockImplementation((...a: unknown[]) => void (stdout += a.map(String).join(' ') + '\n')),
    vi.spyOn(console, 'warn').mockImplementation((...a: unknown[]) => void (stderr += a.map(String).join(' ') + '\n')),
    vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => void (stderr += a.map(String).join(' ') + '\n')),
  ];
  Object.defineProperty(process, 'stdin', { value: Readable.from([opts.stdin ?? '']), configurable: true });
  process.exitCode = undefined;

  try {
    vi.resetModules();
    const cli = await import('../../src/cli.js');
    await cli.main(['node', 'code-audit', ...argv]);
  } catch (e) {
    if (!(e instanceof ExitSignal)) {
      stderr += `${e instanceof Error ? e.stack ?? e.message : String(e)}\n`;
      if (exitCode === undefined) exitCode = 1;
    }
  } finally {
    const code = exitCode ?? (typeof process.exitCode === 'number' ? process.exitCode : 0);
    exitCode = code;
    for (const s of spies) s.mockRestore();
    if (savedStdin) Object.defineProperty(process, 'stdin', savedStdin);
    process.exitCode = savedExitCode;
    for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
    Object.assign(process.env, savedEnv);
  }
  return { stdout, stderr, exitCode: exitCode ?? 0 };
}
