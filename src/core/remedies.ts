/**
 * The words every finding's remedy uses to say how to record a deliberate
 * exception, so the dismiss command reads the same in every rule.
 */

/** The command that records a deliberate exception to a finding. */
export const DISMISS_COMMAND = '`code-audit dismiss <fingerprint> --reason "…"`';

/** The closing clause of a remedy whose code can be right as it stands. */
export const DISMISS_WITH_REASON = `dismiss this finding with that reason (${DISMISS_COMMAND}).`;
