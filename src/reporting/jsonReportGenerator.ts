/**
 * JSON Report Generator (Functional)
 * Generates JSON formatted audit reports
 */

import { AuditResult } from '../types.js';
import { getFilesProcessed, getFactsConsumed, isReducerStatus } from '../pipeline.js';
import { fingerprint, buildFingerprintInput } from '../fingerprint.js';

/**
 * Options for the JSON report: pretty-printing, whether to include metadata and
 * recommendations, and extra fields to merge in.
 */
export interface JSONReportConfig {
  pretty?: boolean;
  includeMetadata?: boolean;
  includeRecommendations?: boolean;
  customFields?: Record<string, any>;
}

/**
 * Generate a JSON report from audit results.
 *
 * @param result - The audit result to serialize.
 * @param config - Optional pretty-printing and metadata options.
 * @returns The JSON report string.
 */
export function generateJSONReport(
  result: AuditResult,
  config?: JSONReportConfig
): string {
  const pretty = config?.pretty ?? true;
  const includeMetadata = config?.includeMetadata ?? true;
  const includeRecommendations = config?.includeRecommendations ?? true;
  
  const report = createReportObject(result, {
    includeMetadata,
    includeRecommendations,
    customFields: config?.customFields
  });
  
  return JSON.stringify(report, null, pretty ? 2 : 0);
}

/**
 * Create the report object structure
 */
function createReportObject(
  result: AuditResult,
  options: {
    includeMetadata: boolean;
    includeRecommendations: boolean;
    customFields?: Record<string, any>;
  }
): any {
  const report: any = {
    timestamp: result.timestamp,
    summary: result.summary,
    analyzerResults: transformAnalyzerResults(result.analyzerResults)
  };
  
  if (options.includeRecommendations && result.recommendations) {
    report.recommendations = result.recommendations;
  }
  
  if (options.includeMetadata && result.metadata) {
    report.metadata = result.metadata;
  }

  // Include baseline block when present (Spec 18 R2)
  if (result.metadata?.baseline) {
    report.baseline = result.metadata.baseline;
  }
  
  if (options.customFields) {
    Object.assign(report, options.customFields);
  }
  
  return report;
}

/**
 * Transform analyzer results for better JSON structure
 */
function transformAnalyzerResults(analyzerResults: AuditResult['analyzerResults']): any {
  const transformed: any = {};
  
  for (const [analyzer, result] of Object.entries(analyzerResults)) {
    transformed[analyzer] = {
      status: result.status,
      summary: {
        totalViolations: result.violations.length,
        bySeverity: countBySeverity(result.violations),
        // A reducer doesn't count files — it consumes facts. Emitting
        // filesProcessed: 0 for it would read as "scanned nothing", a claim the
        // reducer never made. Omit the field for reducers and carry factsConsumed
        // instead, so presence (not the number) is what distinguishes "scanned
        // nothing" from "doesn't count files".
        ...(isReducerStatus(result.status)
          ? { factsConsumed: getFactsConsumed(result.status) }
          : { filesProcessed: getFilesProcessed(result.status) }),
        executionTime: result.executionTime
      },
      violations: result.violations.map(violation => ({
        // Spread the violation verbatim: fields the reporter doesn't know
        // (the Go rules' `category`, `details`, `suggestion`) were
        // previously dropped by a TypeScript-only allowlist below. A seam that
        // silently discards what it doesn't recognize is the same defect as the
        // old `analyzerResults.go` bucket filtering on `v.analyzer === 'go'` —
        // which never matched the subprocess's real labels. Preserve everything;
        // only normalize the one field that needs it.
        ...violation,
        // Spec 57 — surface the fingerprint so `code-audit dismiss <fp>` can
        // address exactly this finding (same tuple SARIF's partialFingerprints uses).
        fingerprint: fingerprint(buildFingerprintInput(violation)),
      })),
      ...(result.errors && { errors: result.errors })
    };
  }
  
  return transformed;
}

/**
 * Count violations by severity
 */
function countBySeverity(violations: any[]): Record<string, number> {
  return violations.reduce((acc, violation) => {
    acc[violation.severity] = (acc[violation.severity] || 0) + 1;
    return acc;
  }, {} as Record<string, number>);
}

/**
 * Generate a compact JSON report (minimal size).
 *
 * @param result - The audit result to serialize.
 * @returns The compact JSON report string.
 */
export function generateCompactJSONReport(result: AuditResult): string {
  const compactReport = {
    t: result.timestamp,
    s: {
      tv: result.summary.totalViolations,
      // Spec 57 — dismissed count, alongside (never subtracted from) `tv`.
      d: result.summary.dismissed ?? 0,
      c: result.summary.criticalIssues,
      se: result.summary.severe,
      a: result.summary.high
    },
    v: Object.entries(result.analyzerResults).flatMap(([analyzer, data]) =>
      data.violations.map(v => ({
        a: analyzer,
        f: v.file,
        l: v.line,
        s: v.severity.charAt(0), // c, s, a
        m: v.message,
        ...(v.profile ? { p: v.profile } : {})
      }))
    )
  };
  
  return JSON.stringify(compactReport);
}

/** The JSON report generator's functions as one object, for callers of the former class API. */
export const JSONReportGenerator = {
  generate: generateJSONReport
};