/**
 * Spec 57 — Dismissals.
 *
 * A dismissal clears exactly one finding, scoped by its fingerprint (rule +
 * file + symbol, via the shared `buildFingerprintInput`/`fingerprint` tuple the
 * baseline, SARIF and tasks already use). It is a *decision about specific code*,
 * not configuration, so it lives in its own committed dotfile — never in
 * `.codeauditor.json`.
 *
 * What distinguishes a dismissal from a baseline (which was repeatedly rejected
 * because it accumulates and nobody revisits it):
 *
 *   - a **written reason is required** (a dismissal without one is a config error),
 *   - it is **scoped to one finding** (not the rule, not the file), and
 *   - it is **counted in every report** ("43 findings, 3 dismissed"), never
 *     silently subtracted from the total.
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fingerprint, buildFingerprintInput, fingerprintCandidates, recordedPaths } from './fingerprint.js';
import { canonicalRuleId } from './ruleAliases.js';
import { extractSymbol } from './symbols.js';
import type { AuditResult, Violation } from './types.js';

// ── Types ────────────────────────────────────────────────────────────────────

/** One dismissed finding. `reason` is the product — a dismissal without one is a suppression. */
export interface DismissalEntry {
  /** SHA-256 fingerprint of [analyzer, rule, file, symbol] — the scoping key. */
  fingerprint: string;
  /** Canonical rule ID, for grouping/readability (R4) and the telemetry payload (R2). */
  rule: string;
  /** Repository-relative file path at dismissal time, for readability (the fingerprint is the identity). */
  file: string;
  /** Canonical symbol at dismissal time, for readability. */
  symbol: string;
  /** Why this finding was dismissed — REQUIRED. The reason is the product. */
  reason: string;
  /** ISO-8601 timestamp of the dismissal. */
  dismissedAt: string;
  /** Tool version (package.json) at dismissal time. */
  toolVersion: string;
}

/** The committed dismissals file. */
export interface DismissalsFile {
  schemaVersion: 1;
  entries: DismissalEntry[];
}

/** Result of matching a run's findings against the dismissals file. */
export interface DismissalMatch {
  /** Findings whose fingerprint is dismissed — they never gate. */
  dismissed: Violation[];
  /** Findings with no matching dismissal — they gate normally. */
  active: Violation[];
}

// ── Constants ────────────────────────────────────────────────────────────────

const DISMISSALS_FILENAME = '.codeauditor.dismissals.json';
const SCHEMA_VERSION = 1;

// ── Load / save ──────────────────────────────────────────────────────────────

/**
 * Load the dismissals file from the project root. Returns `null` when absent.
 *
 * When the file exists but is structurally invalid (wrong schema version, or an
 * entry missing a non-empty `fingerprint`/`reason`), a config error is reported
 * to stderr and `null` is returned — the run proceeds with zero dismissals
 * rather than silently honouring a malformed suppression list.
 *
 * @param projectRoot - Project root that contains the dismissals file.
 * @returns The parsed dismissals file, or null when absent or structurally invalid.
 */
export function loadDismissals(projectRoot: string): DismissalsFile | null {
  const filePath = path.join(projectRoot, DISMISSALS_FILENAME);
  try {
    if (!existsSync(filePath)) return null;
    const parsed = JSON.parse(readFileSync(filePath, 'utf-8'));
    if (!parsed || parsed.schemaVersion !== SCHEMA_VERSION || !Array.isArray(parsed.entries)) {
      console.error(
        `Dismissals file has an unsupported shape (expected schemaVersion ${SCHEMA_VERSION} with an "entries" array): ${filePath}`,
      );
      return null;
    }
    const invalid = parsed.entries.filter(
      (e: any) => typeof e.fingerprint !== 'string' || !e.fingerprint || typeof e.reason !== 'string' || !e.reason.trim(),
    );
    if (invalid.length > 0) {
      console.error(
        `Dismissals file has ${invalid.length} entry(ies) missing a fingerprint or a non-empty reason ` +
          `(a dismissal without a reason is a config error, not a suppression): ${filePath}`,
      );
      return null;
    }
    return parsed as DismissalsFile;
  } catch {
    return null;
  }
}

/** Write the dismissals file to the project root (committed, reviewable in a diff). */
export function saveDismissals(projectRoot: string, dismissals: DismissalsFile): void {
  const filePath = path.join(projectRoot, DISMISSALS_FILENAME);
  writeFileSync(filePath, JSON.stringify(dismissals, null, 2) + '\n', 'utf-8');
}

// ── Mutation ─────────────────────────────────────────────────────────────────

/**
 * Build a dismissal entry from a live violation and a required reason.
 *
 * @param violation - The live violation being dismissed.
 * @param reason - Why the finding is dismissed (required, non-empty).
 * @param toolVersion - Tool version (package.json) at dismissal time.
 * @returns A dismissal entry keyed by the violation's fingerprint.
 */
export function buildDismissalEntry(violation: Violation, reason: string, toolVersion: string): DismissalEntry {
  const input = buildFingerprintInput(violation);
  return {
    fingerprint: fingerprint(input),
    rule: canonicalRuleId(violation.rule ?? ''),
    // Repository-relative, like the fingerprint: this file is committed.
    file: input.file,
    symbol: extractSymbol(violation),
    reason,
    dismissedAt: new Date().toISOString(),
    toolVersion,
  };
}

/**
 * Add (or replace) a dismissal entry, keyed by fingerprint. Idempotent: re-
 * dismissing an already-dismissed finding updates its reason and timestamp.
 *
 * @param projectRoot - Project root holding the dismissals file.
 * @param entry - Dismissal entry to add or replace (keyed by fingerprint).
 * @returns The updated dismissals file.
 */
export function upsertDismissal(projectRoot: string, entry: DismissalEntry): DismissalsFile {
  const dismissals = loadDismissals(projectRoot) ?? { schemaVersion: SCHEMA_VERSION as 1, entries: [] };
  const existing = dismissals.entries.find((e) => e.fingerprint === entry.fingerprint);
  if (existing) {
    Object.assign(existing, entry);
  } else {
    dismissals.entries.push(entry);
  }
  saveDismissals(projectRoot, dismissals);
  return dismissals;
}

// ── Matching ─────────────────────────────────────────────────────────────────

/**
 * Partition a run's findings into dismissed vs active by fingerprint.
 *
 * @param violations - Findings from this run.
 * @param dismissals - The committed dismissals file to match against.
 * @returns Findings partitioned into dismissed and active.
 */
export function matchDismissals(
  violations: Violation[],
  dismissals: DismissalsFile,
): DismissalMatch {
  const dismissalMap = new Map<string, DismissalEntry>();
  for (const entry of dismissals.entries) dismissalMap.set(entry.fingerprint, entry);

  const dismissed: Violation[] = [];
  const active: Violation[] = [];

  const recorded = recordedPaths(dismissals.entries.map((e) => e.file ?? ''));
  for (const v of violations) {
    if (fingerprintCandidates(v, recorded).some((fp) => dismissalMap.has(fp))) dismissed.push(v);
    else active.push(v);
  }

  return { dismissed, active };
}

/**
 * Apply dismissals to a completed audit result: mark dismissed findings so the
 * gate skips them, and record the dismissed count in the summary (never subtracted
 * from `totalViolations`).
 *
 * @param result - Completed audit result whose findings are marked dismissed.
 * @param projectRoot - Project root holding the dismissals file.
 */
export function applyDismissals(result: AuditResult, projectRoot: string): void {
  const dismissals = loadDismissals(projectRoot);
  result.summary.dismissed = 0;
  if (!dismissals) return;

  const violations = Object.values(result.analyzerResults).flatMap((r) => r.violations);
  const { dismissed } = matchDismissals(violations, dismissals);

  for (const v of dismissed) {
    (v as Violation).dismissed = true;
  }
  result.summary.dismissed = dismissed.length;
}

/** Where a fingerprint is looked up, in order: the findings earlier runs
 *  reported (recorded in the index, no audit), then an audit of the
 *  uncommitted edit (the files git reports changed against HEAD, as the gate
 *  audits them), then an audit of the whole project. */
export type DismissScope = 'recorded' | 'changed' | 'full';

/**
 * The finding a fingerprint names. What earlier runs reported is searched
 * first; failing that, a live audit of the uncommitted edit:
 * it is what the gate audited when it printed the fingerprint, and only an
 * audit of an edit holds the findings that judge one (weakened-test), which a
 * full audit never emits. A full audit is searched next, for a fingerprint from
 * a full report, and also when the edit cannot be audited (not a git
 * repository).
 *
 * @param fingerprintArg - The fingerprint to resolve.
 * @param audit - Runs an audit at a scope and returns its findings.
 * @param recorded - The finding an earlier run reported under a fingerprint,
 *   if any. Tried first: the run that printed the fingerprint recorded it, so
 *   no audit is needed, and it is still there after its file is deleted.
 * @returns The matching finding and the scope it came from, or null.
 */
export async function resolveFingerprint(
  fingerprintArg: string,
  audit: (scope: Exclude<DismissScope, 'recorded'>) => Promise<readonly Violation[]>,
  recorded?: (fingerprint: string) => Violation | null,
): Promise<{ finding: Violation; scope: DismissScope } | null> {
  const reported = recorded?.(fingerprintArg);
  if (reported) return { finding: reported, scope: 'recorded' };
  for (const scope of ['changed', 'full'] as const) {
    let findings: readonly Violation[];
    try {
      findings = await audit(scope);
    } catch (err) {
      if (scope === 'full') throw err;
      continue;
    }
    const finding = findings.find((v) => fingerprintCandidates(v).includes(fingerprintArg));
    if (finding) return { finding, scope };
  }
  return null;
}
