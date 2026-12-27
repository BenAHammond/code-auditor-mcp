/**
 * The words every finding's remedy uses to say how to record a deliberate
 * exception, so the dismiss command reads the same in every rule.
 */

/** The command that records a deliberate exception to a finding. */
export const DISMISS_COMMAND = '`code-audit dismiss <fingerprint> --reason "…"`';

/** The closing clause of a remedy whose code can be right as it stands. */
export const DISMISS_WITH_REASON = `dismiss this finding with that reason (${DISMISS_COMMAND}).`;

/**
 * Line numbers as prose: "4", "4 and 9", "4, 7 and 9" — sorted, each once.
 *
 * @param lines - The line numbers, in any order, repeats allowed.
 * @returns The list for a finding's message.
 */
export function listLines(lines: readonly number[]): string {
  const sorted = [...new Set(lines)].sort((a, b) => a - b).map(String);
  return sorted.length <= 1 ? sorted.join('') : `${sorted.slice(0, -1).join(', ')} and ${sorted[sorted.length - 1]}`;
}
