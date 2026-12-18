/**
 * `code-audit audit --path . --format json --output <out>` in-process, for the
 * integration suites that read the JSON report (test/hermetic/cli.ts).
 */
import { runCliInProcess, type CliResult } from './cli.js';

/**
 * Audit `cwd`, writing the JSON report into `out`.
 * @param cwd - The project directory (the audit's `--path .`).
 * @param out - The report directory.
 * @param env - Extra environment for the run (undefined deletes a variable).
 * @param extraArgs - Further CLI arguments.
 * @returns The run's output and exit code.
 */
export async function auditJson(
  cwd: string,
  out: string,
  env: Record<string, string | undefined> = {},
  extraArgs: string[] = [],
): Promise<CliResult> {
  return runCliInProcess(['audit', '--path', '.', '--format', 'json', '--output', out, ...extraArgs], {
    cwd,
    env: { CODE_AUDITOR_TELEMETRY: '0', ...env },
  });
}
