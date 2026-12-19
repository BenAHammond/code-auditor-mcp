/**
 * Config-error gate: a run whose `.codeauditor.json` rules failed validation
 * did not enforce the project's own rules, so it must not exit 0 as if it
 * had. Each invalid rule is printed (naming the rule and the bad field), and
 * the run exits with the broken-tool code — any non-zero code but 2, which
 * the hook contract reports loudly as a broken setup rather than a finding.
 */
import { BROKEN_TOOL_EXIT } from './zeroFilesGate.js';

/** A failed config-error gate: what to print and the exit code. */
export interface ConfigErrorFailure {
  exitCode: number;
  message: string;
}

/**
 * Judge a run's diagnostics against the config-error gate.
 *
 * @param diagnostics - The run's `metadata.diagnostics`.
 * @returns The failure to report, or null when the rules config is valid.
 */
export function configErrorFailure(diagnostics: ReadonlyArray<{ kind?: string; message?: string }>): ConfigErrorFailure | null {
  const errors = diagnostics.filter((d) => d.kind === 'config-error');
  if (errors.length === 0) return null;
  return {
    exitCode: BROKEN_TOOL_EXIT,
    message: [
      `Config error: .codeauditor.json has ${errors.length} invalid rule entr${errors.length === 1 ? 'y' : 'ies'}; the project's rules were not enforced.`,
      ...errors.map((d) => `  - ${d.message ?? '(no message)'}`),
    ].join('\n'),
  };
}
