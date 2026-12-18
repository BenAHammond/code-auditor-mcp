/**
 * Run the code-audit CLI from a test, in-process (test/hermetic/cli.ts): no
 * subprocess, no build. A plain module, not a spec: importing a spec file
 * registers its tests in the importer.
 */
import { runCliInProcess, type CliResult } from '../../test/hermetic/cli.js';

export interface RunCliOptions {
  /** Text on stdin (e.g. the file list for `changed --stdin`). */
  stdin?: string;
  /** CODE_AUDITOR_DATA_DIR; defaults to `cwd`. */
  dataDir?: string;
  /** Extra environment for the run. */
  env?: Record<string, string | undefined>;
}

/**
 * Run the CLI in `cwd` with its data directory there too (unless overridden).
 *
 * @param args The CLI arguments.
 * @param cwd The working directory.
 * @param opts stdin, data dir and extra environment.
 * @returns The output streams and exit code.
 */
export async function runCli(args: string, cwd: string, opts: RunCliOptions = {}): Promise<CliResult> {
  return runCliInProcess(args, {
    cwd,
    stdin: opts.stdin,
    env: { CODE_AUDITOR_DATA_DIR: opts.dataDir ?? cwd, ...opts.env },
  });
}
