/**
 * Shared hook adapter core — reads stdin, runs a diff-scoped audit, writes stdout.
 *
 * Each tool's hook adapter (cursor.ts, codex.ts) is a thin payload mapper that:
 * 1. Reads the tool-specific stdin JSON
 * 2. Extracts edited file paths
 * 3. Calls runHookAudit() with those paths
 * 4. Maps audit results back to the tool's stdout contract
 *
 * Phase 0 live-docs verification (2026-07-20):
 *   - Cursor postToolUse (Write matcher): BLOCKING (exit 2, additional_context)
 *     Verified: cursor.com/docs/hooks + cursor.com/docs/reference/third-party-hooks
 *   - Cursor afterFileEdit: EXISTS but observation-only — NOT used for blocking
 *   - Codex PostToolUse: blocking (exit 2 replaces tool result with feedback)
 *     Verified: learn.chatgpt.com/docs/extend/hooks
 *   - Claude Code PostToolUse: blocking (exit 2 blocks the edit)
 *     Cursor reads .claude/settings.json natively via third-party hooks compat
 */

import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import { createAuditRunner } from '../auditRunner.js';
import { initParsers } from '../languages/index.js';
import { BLOCKING_SEVERITIES, type Severity, type AuditScope, type Violation } from '../types.js';
import { computeGatingDecision } from '../enforcement/gate.js';

export interface HookAuditInput {
  filePaths: string[];      // Absolute or relative paths to audit
  projectRoot: string;      // Project root directory
  failOn: Severity;         // 'critical' | 'severe' | 'high'
}

export interface HookViolation {
  analyzer: string;
  rule: string;
  severity: Severity;
  message: string;
  file: string;
  line?: number;
  column?: number;
  endLine?: number;
  endColumn?: number;
  enclosingSymbol?: string;
  suggestion?: string;
  details?: string;
}

/** A non-blocking coverage diagnostic — "the analyzer couldn't see this",
 *  never "the code is wrong". Surfaced alongside violations, never gating. */
export interface HookDiagnostic {
  analyzerName: string;
  kind: string;
  message: string;
  file?: string;
  line?: number;
}

export interface HookAuditOutput {
  violations: HookViolation[];
  summary: {
    total: number;
    critical: number;
    severe: number;
    high: number;
  };
  filesAnalyzed: number;
  /** Coverage diagnostics (unresolved SQL/specifier, zero-files, not-run).
   *  Non-blocking — the gate reads only `violations`. */
  diagnostics?: HookDiagnostic[];
}

/**
 * Read all of stdin as a string. Returns empty string on EOF/error.
 * @returns A promise resolving to the full stdin contents.
 */
export async function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    // If stdin is a TTY, there's nothing to read
    if (process.stdin.isTTY) {
      resolve('');
      return;
    }

    const rl = createInterface({
      input: process.stdin,
      output: undefined as any,
      terminal: false,
    });

    const lines: string[] = [];
    rl.on('line', (line) => {
      lines.push(line);
    });
    rl.on('close', () => {
      resolve(lines.join('\n'));
    });
    rl.on('error', () => {
      resolve(lines.join('\n'));
    });

    // Timeout: if nothing arrives in 5s, assume no input
    setTimeout(() => {
      rl.close();
      resolve(lines.join('\n'));
    }, 5000).unref();
  });
}

/**
 * Run a diff-scoped audit on the given file paths.
 * This is the shared core — all hook adapters call this.
 * @param input - The file paths, project root, and severity to audit.
 * @returns The audit output with violations and a severity summary.
 */
export async function runHookAudit(input: HookAuditInput): Promise<HookAuditOutput> {
  if (input.filePaths.length === 0) {
    return {
      violations: [],
      summary: { total: 0, critical: 0, severe: 0, high: 0 },
      filesAnalyzed: 0,
      diagnostics: [],
    };
  }

  // Convert to absolute paths
  const resolvedPaths = [...new Set(input.filePaths.map((f) =>
    resolve(input.projectRoot, f)
  ))];

  // Spec 50 R2 — the gate "looks up" instead of shelling out and waiting. Consult
  // a live daemon first; only trust it when it is `ready` and none of the queried
  // files are stale (R4 — a just-edited file whose re-audit hasn't landed must
  // fall through so the gate never misses a finding). Absent/stale/not-ready all
  // fall through to the in-process path below, byte-identical to before.
  const { resolveDaemon, readDaemonDiagnostics } = await import('../daemon/resolve.js');
  const daemon = await resolveDaemon(input.projectRoot);
  if (daemon.mode === 'ready') {
    const diag = await readDaemonDiagnostics(daemon.socketPath, resolvedPaths);
    if (diag && diag.status === 'ready' && diag.staleFiles.length === 0) {
      return buildHookOutput(diag.diagnostics, [], resolvedPaths.length);
    }
  }

  // Initialize parsers (idempotent once loaded)
  await initParsers();

  // Create runner with the resolved scope
  const runner = createAuditRunner({
    projectRoot: input.projectRoot,
    scope: resolvedPaths as unknown as AuditScope,
  });

  const result = await runner.run();

  // Collect all violations
  const allViolations = Object.values(result.analyzerResults).flatMap(
    (r: any) => r.violations || []
  );

  return buildHookOutput(allViolations, result.metadata?.diagnostics ?? [], result.metadata.filesAnalyzed);
}

/** A finding as the audit or the daemon hands it over: a Violation, possibly with a range and enclosing function. */
type RawFinding = Violation & {
  start?: { line?: number; column?: number };
  end?: { line?: number; column?: number };
  enclosingFunction?: string;
};

/** A coverage diagnostic as the audit hands it over. */
type RawDiagnostic = { analyzerName?: string; analyzer?: string; kind?: string; message: string; file?: string; line?: number };

/**
 * Map the findings that block to the hook's output contract and summarize by
 * severity. What blocks is decided by the same gate as `changed`
 * (computeGatingDecision): a dismissed finding, or one in a file a path profile
 * excludes from the gate, is not one the agent is told to fix.
 */
function buildHookOutput(allViolations: RawFinding[], diagnostics: RawDiagnostic[], filesAnalyzed: number): HookAuditOutput {
  const { blocking } = computeGatingDecision(allViolations, BLOCKING_SEVERITIES);
  const violations: HookViolation[] = blocking.map((v) => ({
    analyzer: v.analyzer || '',
    rule: v.rule,
    severity: v.severity,
    message: v.message,
    file: v.file || '',
    line: v.line ?? v.start?.line,
    column: v.column ?? v.start?.column ?? 1,
    endLine: v.end?.line,
    endColumn: v.end?.column,
    enclosingSymbol: v.symbol || v.enclosingFunction || '',
    suggestion: v.suggestion || '',
    details: typeof v.details === 'string' ? v.details : v.details ? JSON.stringify(v.details) : '',
  }));

  const hookDiagnostics: HookDiagnostic[] = diagnostics.map((d) => ({
    analyzerName: d.analyzerName ?? d.analyzer ?? '',
    kind: d.kind ?? 'diagnostic',
    message: d.message,
    ...(d.file ? { file: d.file } : {}),
    ...(typeof d.line === 'number' ? { line: d.line } : {}),
  }));

  const criticalCount = violations.filter((v) => v.severity === 'critical').length;
  const severeCount = violations.filter((v) => v.severity === 'severe').length;
  const highCount = violations.filter((v) => v.severity === 'high').length;

  return {
    violations,
    summary: {
      total: violations.length,
      critical: criticalCount,
      severe: severeCount,
      high: highCount,
    },
    filesAnalyzed,
    ...(hookDiagnostics.length > 0 && { diagnostics: hookDiagnostics }),
  };
}

/**
 * Check if violations at or above failOn severity exist.
 * @param violations - The violations to scan.
 * @param failOn - The minimum severity that gates the edit.
 * @returns True when any violation is at or above the fail-on severity.
 */
export function hasViolationsAtOrAbove(
  violations: HookViolation[],
  failOn: Severity,
): boolean {
  const severityOrder: Severity[] = ['critical', 'severe', 'high'];
  const failIndex = severityOrder.indexOf(failOn);
  return violations.some((v) => {
    const vIndex = severityOrder.indexOf(v.severity);
    return vIndex >= 0 && vIndex <= failIndex;
  });
}
