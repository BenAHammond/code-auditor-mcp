/**
 * Reported-finding storage — the `reported_findings` table. Every audit
 * records the findings it reported, keyed by project and fingerprint, so
 * `dismiss` and `report-fp` can find the finding a fingerprint names without
 * re-running an audit, including one on a file a later commit deleted.
 */

import type { SqliteDatabase } from '../sqlite/types.js';
import { tryParseJson } from './shared.js';

/** What a later command needs of a reported finding: its fingerprint input, and where it was for telemetry. */
export interface ReportedFinding {
  analyzer?: string;
  rule?: string;
  file: string;
  symbol?: string;
  line?: number;
  column?: number;
  severity?: string;
}

/** How long a reported finding stays findable after the last run that reported it. */
const KEEP_MS = 30 * 24 * 60 * 60 * 1000;

/** The oldest report time still findable at `now`, as the stored ISO string. */
function oldestKept(now: Date): string {
  return new Date(now.getTime() - KEEP_MS).toISOString();
}

/** Data access for the `reported_findings` table. */
export class ReportedFindingsIndex {
  /**
   * Wrap the shared SQLite handle.
   * @param db the SQLite database handle.
   */
  constructor(private db: SqliteDatabase) {}

  /**
   * Record the findings one run reported, each under every fingerprint it is
   * known by, and drop records no run has reported for 30 days.
   * @param projectPath the project the run audited.
   * @param findings each reported finding with the fingerprints that name it.
   */
  record(projectPath: string, findings: ReadonlyArray<{ fingerprints: readonly string[]; finding: ReportedFinding }>): void {
    const now = new Date();
    const put = this.db.prepare(
      'INSERT OR REPLACE INTO reported_findings (project_path, fingerprint, finding_json, reported_at) VALUES (?, ?, ?, ?)',
    );
    const write = this.db.transaction(() => {
      for (const { fingerprints, finding } of findings) {
        const json = JSON.stringify(finding);
        for (const fp of fingerprints) put.run(projectPath, fp, json, now.toISOString());
      }
      this.db.prepare('DELETE FROM reported_findings WHERE reported_at < ?').run(oldestKept(now));
    });
    write();
  }

  /**
   * The finding a run in `projectPath` last reported under `fingerprint`.
   * @param projectPath the project the fingerprint was reported in.
   * @param fingerprint the fingerprint a report printed.
   * @returns the recorded finding, or null when no run reported it in the last 30 days.
   */
  find(projectPath: string, fingerprint: string): ReportedFinding | null {
    const row = this.db.prepare('SELECT finding_json FROM reported_findings WHERE project_path = ? AND fingerprint = ? AND reported_at >= ?')
      .get(projectPath, fingerprint, oldestKept(new Date())) as { finding_json: string } | undefined;
    return row ? (tryParseJson(row.finding_json) as ReportedFinding | null) : null;
  }
}
