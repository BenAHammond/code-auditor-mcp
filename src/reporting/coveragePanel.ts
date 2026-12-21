/**
 * The coverage panel line (Spec 47 R2) — the one-line rule-verdict summary that
 * leads the CLI audit report.
 *
 * A rule verdict ("N clean") is only as wide as the tree it ran over. When
 * discovery drops files as `extension not known` (a language the auditor has
 * no adapter for), the rules never saw them, so the panel names that share
 * beside the verdicts — otherwise "87 clean" reads as a verdict on a tree the
 * auditor mostly did not read.
 */

import type { AuditResult, FileAccountingSummary } from '../types.js';

/** The drop reason that means "the auditor does not read this language". */
const UNKNOWN_EXTENSION_REASON = 'extension not known';

/**
 * The panel segment naming files dropped as `extension not known`, or `''`
 * when none were (so a fully-read run prints the panel line unchanged).
 *
 * @param fa - The run's file accounting summary, if any.
 * @returns ` · N of T files not analyzed (extension not known)`, or `''`.
 */
export function unreadShareSegment(fa: FileAccountingSummary | undefined): string {
  // A partial entry was consumed by a later layer (a loader manifest the
  // module graph read), so it is not "not analyzed".
  const reason = fa?.reasons?.[UNKNOWN_EXTENSION_REASON];
  const unknown = (reason?.count ?? 0) - (reason?.files ?? []).filter((f) => f.partial).length;
  if (!fa || unknown <= 0) return '';
  const total = fa.touched;
  return ` · ${unknown.toLocaleString()} of ${total.toLocaleString()} files not analyzed (${UNKNOWN_EXTENSION_REASON})`;
}

/**
 * Build the coverage panel line from an audit result.
 *
 * @param result - The audit result (reads `metadata.coverage`,
 *   `metadata.diagnostics`, `metadata.fileAccounting`, `summary.heldOut`).
 * @returns The panel line (uncoloured), or `null` when there is no coverage.
 */
export function formatCoveragePanelLine(result: AuditResult): string | null {
  const coverage = result.metadata?.coverage;
  if (!coverage || coverage.length === 0) return null;
  // Spec 69 §10 R4 — the site-level cannot-fire count (unproven DB-access
  // receiver sites) sits beside the rule-level states, so one line reports
  // both the per-rule verdict and the per-call-site gap the affected rules
  // may have under-reported on.
  const unprovenSiteCount = (result.metadata?.diagnostics ?? [])
    .filter((d: any) => d.kind === 'cannot-fire' && d.analyzerName === 'schema')
    .length;
  const heldOutByProfile = result.summary?.heldOut ?? 0;
  const count = (state: string) => coverage.filter((c) => c.state === state).length;
  // Spec 69 §10 R4 follow-up — "clean" is not a printable verdict while any
  // site is unproven (cannot-fire) or held out by a path profile: a rule that
  // reports "clean" may have under-reported on access it could not observe.
  const cleanSuppressed = unprovenSiteCount > 0 || heldOutByProfile > 0;
  const cleanPart = cleanSuppressed ? '' : `${count('clean')} clean · `;
  return (
    `── Coverage panel ── ${count('fired')} fired · ${cleanPart}` +
    `${count('incomplete')} incomplete · ${count('notApplicable')} not-applicable · ` +
    `${count('unsupported')} unsupported · ` +
    `${count('cannot-fire')} cannot-fire · ${unprovenSiteCount} unproven sites · ` +
    `${heldOutByProfile} held out by profile` +
    unreadShareSegment(result.metadata?.fileAccounting as FileAccountingSummary | undefined)
  );
}
