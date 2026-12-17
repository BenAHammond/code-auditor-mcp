/**
 * The zero-files gate: an enabled analyzer that matched no source file is a
 * dark analyzer — a broken tool. The hook contract reserves exit 2 for "a
 * gating rule fired on a new finding", so this gate exits with 1.
 */

/** Exit code for a run whose tool is broken (any non-zero code but 2). */
export const BROKEN_TOOL_EXIT = 1;

/** A failed zero-files gate: what to print and the exit code. */
export interface ZeroFilesFailure {
  exitCode: number;
  message: string;
}

/**
 * Judge a run's diagnostics against the zero-files gate.
 *
 * @param diagnostics - The run's `metadata.diagnostics`.
 * @returns The failure to report, or null when every enabled analyzer matched files.
 */
export function zeroFilesFailure(diagnostics: ReadonlyArray<{ kind?: string; analyzer?: string; analyzerName?: string }>): ZeroFilesFailure | null {
  const dark = diagnostics.filter((d) => d.kind === 'zero-files');
  if (dark.length === 0) return null;
  const names = dark.map((d) => d.analyzerName ?? d.analyzer).join(', ');
  return {
    exitCode: BROKEN_TOOL_EXIT,
    message: `Zero-files failure: ${dark.length} analyzer(s) matched zero source files (${names})`,
  };
}
