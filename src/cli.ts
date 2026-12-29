#!/usr/bin/env node

/**
 * Code Auditor CLI - Enhanced with AI Tool Integration
 */

import { Command } from 'commander';
import chalk from 'chalk';
import { createAuditRunner } from './auditRunner.js';
import { readHookNotice } from './hookLog.js';
import { promises as fs, realpathSync } from 'fs';
import { fileURLToPath } from 'url';
import { createInterface } from 'readline';
import { dirname, isAbsolute, join, relative, resolve } from 'path';
import { PACKAGE_VERSION, DEFAULT_RULE_REQUEST_BASE_URL } from './constants.js';
import inquirer from 'inquirer';
import { CodeMapGenerator } from './services/CodeMapGenerator.js';
import { initParsers } from './languages/index.js';
import { queryParser } from './search/QueryParser.js';
import { CodeIndexDB } from './codeIndexDB.js';
import { getFilesProcessed, getFactsConsumed, isVisitorStatus, isReducerStatus } from './pipeline.js';
import { createBaselineFromFindings, saveBaseline, loadBaseline, diffBaselines } from './baseline.js';
import { fingerprint, buildFingerprintInput } from './fingerprint.js';
import { buildDismissalEntry, loadDismissals, resolveFingerprint, upsertDismissal } from './dismissals.js';
import { askDismissalConsent, falsePositiveIssueUrl, shouldAskConsent } from './feedbackConsent.js';
import { resolveTelemetryConfig, signatureForFinding, buildTelemetryPayload, formatTelemetryPreview, sendTelemetry, languageHint, telemetryStatus, telemetryEnable, telemetryDisable, postJson } from './telemetry.js';
import { getInstallId } from './installConfig.js';
import { computeGatingDecision } from './enforcement/gate.js';
import { BLOCKING_SEVERITIES, SEVERITIES, type Severity, type AuditScope, type SearchOptions, type AuditResult, type Violation, allViolations } from './types.js';
import { rankFilesByPriority, orderFindingsWithinFile } from './nextFile.js';
import { runNextFile } from './nextFileIncremental.js';
import { describeSqliteBackend } from './sqlite/driver.js';
import { isRuleTimingEnabled } from './analyzers/ruleTiming.js';
import { gateBudgetResolutions } from './config/defaults.js';
import { buildCandidatesArtifact } from './phase/candidates.js';
import { formatCoveragePanelLine } from './reporting/coveragePanel.js';
import { zeroFilesFailure } from './zeroFilesGate.js';
import { configErrorFailure } from './configErrorGate.js';
import { type ConventionRow } from './conventions/proposeRules.js';
import { heldProposals } from './conventions/heldProposals.js';
import { hasImportGraph } from './conventions/boundaryMiner.js';
import { runInit } from './conventions/init.js';
import { discoverProjectRoot } from './dataPaths.js';
import { DEFAULT_CONVENTIONS_CONFIG } from './config/conventionsConfig.js';

const program = new Command();

// Legacy severity names that were renamed off Spec-54's "advisory" back to "high"
// (Spec-54's third tier rendered as "advisory", which read as optional — the very
// word shape the rename was meant to eliminate — so it is now "high").
// `--fail-on advisory` must fail loudly and name the new tier, not emit a generic
// "must be one of" list that leaves the user guessing what `advisory` became.
const LEGACY_SEVERITY_NAMES: Record<string, string> = { advisory: 'high' };

// CLI option descriptions, hoisted so the 30+ subcommands' repeated
// option() / -p,--path descriptions share one source.
const OPTION_OUTPUT_AS_JSON = 'Output as JSON';
const OPTION_PROJECT_PATH = 'Project path';
const OPTION_PROJECT_ROOT_PATH = 'Project root path';
const OPTION_PROJECT_ROOT = 'Project root';
const OPTION_CONFIGURATION_NAME = 'Configuration name';
const UNKNOWN_ERROR = 'Unknown error';

// "file:line" suffix for a finding row; empty when the finding has no line.
function lineSuffix(line?: number): string {
  return line ? `:${line}` : '';
}

// Spec 44 R4 — file accounting summary line + `--explain-skipped` breakdown.
// The full per-reason file lists live in the JSON report (`metadata.fileAccounting`);
// the CLI preview is bounded to the first ~20 files per reason.
function printFileAccounting(result: any, explainSkipped: boolean): void {
  const fa = result?.metadata?.fileAccounting;
  if (!fa) return;
  const reasons = fa.reasons ?? {};
  const reasonNames = Object.keys(reasons);
  const reasonCount = reasonNames.length;
  const partialSeg =
    fa.partiallyAnalyzed > 0
      ? ` · ${fa.partiallyAnalyzed.toLocaleString()} partially analyzed`
      : '';
  console.log(
    chalk.gray(
      `${fa.analyzed.toLocaleString()} analyzed` +
        `${partialSeg}` +
        ` · ${fa.dropped.toLocaleString()} dropped` +
        ` (${reasonCount} reason${reasonCount !== 1 ? 's' : ''})`
    )
  );
  if (!explainSkipped) return;
  if (reasonCount > 0) {
    console.log(chalk.gray('\n── Skipped files (by reason) ────────────────'));
    for (const name of reasonNames.sort(
      (a, b) => (reasons[b] as any).count - (reasons[a] as any).count
    )) {
      const { count, files } = reasons[name] as {
        count: number;
        files: Array<{ filePath: string; partial?: boolean }>;
      };
      const partialCount = files.filter((f) => f.partial).length;
      const label =
        partialCount > 0
          ? `${name}: ${count.toLocaleString()} (${partialCount.toLocaleString()} partially analyzed)`
          : `${name}: ${count.toLocaleString()}`;
      console.log(`  ${label}`);
      for (const f of files.slice(0, 20)) {
        console.log(`    ${f.filePath}${f.partial ? '  (partially analyzed)' : ''}`);
      }
      if (files.length > 20) console.log(`    … and ${files.length - 20} more`);
    }
  }
  // Spec 45 R3 — infrastructure prunes are directory-basename match counts, not
  // file counts. Say so explicitly so `node_modules 2` can't be misread as two
  // files (it's two directories: ./node_modules and ./infra/node_modules).
  const infraPruned = fa.infraPruned ?? [];
  if (infraPruned.length > 0) {
    console.log(
      chalk.gray('\n── Infrastructure directories pruned (count = directories, not files) ──')
    );
    for (const { directory, rule, directories } of infraPruned) {
      const noun = directories === 1 ? 'directory' : 'directories';
      console.log(`  ${directory} (${directories.toLocaleString()} ${noun})${rule ? ` [${rule}]` : ''}`);
    }
  }
}

// Configure the main program
program
  .name('code-auditor')
  .description('TypeScript/JavaScript code quality auditor with AI tool integration')
  .version(`${PACKAGE_VERSION} (sqlite: ${describeSqliteBackend()})`);

/**
 * Collapse a receiver-resolution reason to a single line for the cannot-fire
 * panel. Reasons embed the receiver text (which can span the SQL of a chained
 * `db.prepare("...").bind(...)`), so newlines must be folded and the result
 * truncated to stay legible in the per-file rollup.
 */
function sanitizeReason(reason: string | undefined): string {
  if (!reason) return '';
  const collapsed = reason.replace(/\s+/g, ' ').trim();
  return collapsed.length > 220 ? `${collapsed.slice(0, 217)}…` : collapsed;
}

/**
 * Print the pre-delta diagnostic panels: coverage, skipped analyzers, ignored
 * config keys, coverage gaps, test coverage, size distributions, and dead
 * clusters. Pure reporting over `result.metadata`.
 */
function printAuditDiagnostics(result: AuditResult): void {
  // ── Coverage panel leads the report (Spec 47 R2) ─────────────
  const panelLine = formatCoveragePanelLine(result);
  if (panelLine) console.log(chalk.gray(panelLine));

  // ── Ignored config keys (Spec 61 R1.4) ─────────────────────────
  const ignoredConfigKeys = (result.metadata?.diagnostics ?? []).filter(
    (d: any) => d.kind === 'config-key-rejected'
  );
  if (ignoredConfigKeys.length > 0) {
    console.log(chalk.yellow(`── Ignored config keys ── ${ignoredConfigKeys.length}`));
    for (const d of ignoredConfigKeys) {
      console.log(chalk.yellow(`  ${d.message}`));
    }
  }

  // ── Cannot-fire sites (Spec 69 §10) ───────────────────────────
  // The cannot-fire verdict surface is the release bar: every DB-access call
  // site whose receiver could not be proven a handle must be *visible with its
  // reason*, never capped or folded into a silent clean. Grouped by file so a
  // reader can see exactly which files the table-reference and data-access
  // rules may have under-reported on.
  const allDiagnostics = result.metadata?.diagnostics ?? [];
  const cannotFireSites = allDiagnostics.filter((d: any) => d.kind === 'cannot-fire');
  if (cannotFireSites.length > 0) {
    const byFile = new Map<string, { lines: number[]; reasons: Set<string> }>();
    for (const d of cannotFireSites) {
      const key = d.file ?? '(unknown)';
      const entry = byFile.get(key) ?? { lines: [], reasons: new Set<string>() };
      if (typeof d.line === 'number') entry.lines.push(d.line);
      const rawReason = typeof d.details?.reason === 'string' ? d.details.reason : d.message;
      const reason = sanitizeReason(rawReason);
      if (reason) entry.reasons.add(reason);
      byFile.set(key, entry);
    }
    console.log(
      chalk.yellow(
        `── Cannot-fire sites ── ${cannotFireSites.length} unproven DB-access call sites across ${byFile.size} files`
      )
    );
    console.log(
      chalk.yellow(
        `   Table-reference and data-access rules may report clean on access they could not observe.`
      )
    );
    for (const [file, entry] of [...byFile.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      const reasons = [...entry.reasons];
      const shown = reasons.slice(0, 2).join(' │ ');
      const more = reasons.length > 2 ? ` (+${reasons.length - 2} more reasons)` : '';
      const loc = entry.lines.length === 1 ? ` (line ${entry.lines[0]})` : '';
      console.log(chalk.yellow(`   ${file} — ${entry.lines.length} site(s)${loc}: ${shown}${more}`));
    }
  }

  // ── Per-rule unproven breakdown (K9) ──────────────────────────
  // The raw unproven-site total answers "which analyzer produced these?"
  // (`schema`); this answers the question the finding actually asks — "which
  // rule may have under-reported?" One unproven site blanks every rule in its
  // `affectedRules` set, so a rule's `count` is the number of sites that could
  // have produced a finding under it, with `causes` naming the emission path
  // that drove each (parse-failure / dialect-undetermined / unresolved-import /
  // unproven-receiver). This is the missing discriminant: it surfaces the 465
  // sites as *per-rule under-report risk*, not a single opaque analyzer total.
  const unprovenByRule = result.summary?.unprovenSitesByRule;
  if (unprovenByRule && Object.keys(unprovenByRule).length > 0) {
    console.log(chalk.yellow(`── Unproven sites by rule ──`));
    const ruleRows = Object.entries(unprovenByRule).sort(([, a], [, b]) => b.count - a.count);
    for (const [rule, entry] of ruleRows) {
      const causes = Object.entries(entry.causes)
        .sort(([, a], [, b]) => b - a)
        .map(([cause, n]) => `${n} ${cause}`)
        .join(' · ');
      console.log(chalk.yellow(`   ${rule} — ${entry.count} site(s): ${causes}`));
    }
  }

  // ── Coverage gaps (Spec 58 follow-up) ─────────────────────────
  const coverageGapKinds = new Set(['likely-build-output', 'unresolved-query', 'unresolved-dynamic-import', 'partial-table-lifecycle', 'partial-table-catalog', 'undefined-class-not-found']);
  const otherCoverageGaps = allDiagnostics.filter((d: { kind?: string }) => coverageGapKinds.has(d.kind ?? ''));
  if (otherCoverageGaps.length > 0) {
    const byKind: Record<string, number> = {};
    for (const d of otherCoverageGaps) byKind[d.kind] = (byKind[d.kind] ?? 0) + 1;
    const totals = Object.entries(byKind)
      .map(([kind, n]) => `${n} ${kind}`)
      .join(' · ');
    console.log(chalk.gray(`── Coverage gaps ── ${totals}`));
    for (const d of otherCoverageGaps.slice(0, 20)) {
      const loc = d.file ? `${d.file}${typeof d.line === 'number' ? `:${d.line}` : ''}` : '(unknown)';
      console.log(chalk.gray(`  ${loc} [${d.kind}] — ${d.message}`));
    }
    if (otherCoverageGaps.length > 20) {
      console.log(chalk.gray(`  … and ${otherCoverageGaps.length - 20} more`));
    }
  }

  // ── Spec 60 R1 — test coverage (reporting, not detection) ─────
  const testCoverage = result.metadata?.testCoverage;
  if (testCoverage) {
    const pct = testCoverage.total > 0
      ? ((testCoverage.tested / testCoverage.total) * 100).toFixed(1)
      : '0.0';
    let line = `tested ${testCoverage.tested}/${testCoverage.total} (${pct}%)` +
      ` · untested-live ${testCoverage.untestedLive}` +
      ` · untested-dead ${testCoverage.untestedDead}`;
    if (testCoverage.deadDrop > 0) {
      line += ` (was ${testCoverage.deadPreException} pre-exception; −${testCoverage.deadDrop} entry points exempted)`;
    }
    console.log(chalk.gray(`── Test coverage ── ${line}`));
  }

  // ── Spec 60 R2 — size distributions (median / p95 / max) ──────
  const sizeDistributions = result.metadata?.sizeDistributions;
  if (sizeDistributions && sizeDistributions.length > 0) {
    console.log(chalk.gray(`── Size distributions ──`));
    for (const d of sizeDistributions) {
      const fmt = (n: number) => Number.isInteger(n) ? String(n) : n.toFixed(1);
      const tail = d.maxEntry
        ? ` (${d.maxEntry.name}${d.maxEntry.fileType ? ` · ${d.maxEntry.fileType}` : ''} · ${d.maxEntry.entityType})`
        : '';
      const pop = d.population ? `${d.population}, n=${d.count}` : `n=${d.count}`;
      console.log(chalk.gray(
        `  ${d.measure} [${pop}]: median ${fmt(d.median)} · p95 ${fmt(d.p95)} · max ${fmt(d.max)}${tail}`
      ));
    }
  }

  // ── Spec 60 R3 — dead-and-duplicated clusters ─────────────────
  const deadClusters = result.metadata?.deadClusters;
  if (deadClusters && deadClusters.length > 0) {
    console.log(chalk.gray(`── Dead-and-duplicated ── ${deadClusters.length} clusters`));
    for (const c of deadClusters.slice(0, 10)) {
      console.log(chalk.gray(`  ${c.count} × ${c.basename}`));
    }
    if (deadClusters.length > 10) {
      console.log(chalk.gray(`  … and ${deadClusters.length - 10} more clusters`));
    }
  }

  // ── Directive K10 — cache GC ─────────────────────────────────
  // State what the GC collected so a silent delete of operator cache is visible.
  const cacheGc = result.metadata?.cacheGc;
  if (cacheGc && (cacheGc.removedCliVersions.length > 0 || cacheGc.removedProjects.length > 0)) {
    const parts: string[] = [];
    if (cacheGc.removedCliVersions.length > 0) {
      parts.push(`${cacheGc.removedCliVersions.length} superseded CLI cop${cacheGc.removedCliVersions.length === 1 ? 'y' : 'ies'}`);
    }
    if (cacheGc.removedProjects.length > 0) {
      parts.push(`${cacheGc.removedProjects.length} abandoned project index${cacheGc.removedProjects.length === 1 ? '' : 'es'}`);
    }
    console.log(chalk.gray(`── Cache GC ── collected ${parts.join(' and ')}`));
  }
}

/**
 * Print the findings summary: the delta view when a baseline exists, or the
 * absolute summary otherwise. Recomputes the dismissed/gating suffixes so the
 * summary is self-contained.
 */
function printFindingSummary(result: AuditResult, violations: any[], baseline: any, options: any): void {
  // Spec 57 — dismissed count is reported alongside the total, never
  // subtracted from it ("43 findings, 3 dismissed").
  const dismissedCount = result.summary.dismissed ?? 0;
  const dismissedSuffix = dismissedCount > 0 ? `, ${dismissedCount} dismissed` : '';
  const gateExcludedCount = violations.filter((v: any) => v.gateExcluded).length;
  const gatingCount = (severity: Severity) =>
    violations.filter(
      (v: any) => v.severity === severity && !v.gateExcluded && !v.dismissed
    ).length;
  // Spec 69 §10 R4 follow-up — the headline states findings, unproven sites,
  // and held-out readings together. Held-out readings are named "held out by
  // profile" (they still count in the total but do not block the gate).
  const heldOutByProfile = result.summary?.heldOut ?? gateExcludedCount;
  const unprovenSites = result.summary?.unprovenSites ?? 0;
  const findingsSuffix =
    `${dismissedSuffix}` +
    `${unprovenSites > 0 ? ` · ${unprovenSites.toLocaleString()} unproven sites` : ''}` +
    `${heldOutByProfile > 0 ? ` · ${heldOutByProfile.toLocaleString()} held out by profile` : ''}`;
  const summaryLine = (label: string, total: number, severity: Severity) =>
    gateExcludedCount > 0
      ? `${label}: ${total} (${gatingCount(severity)} gating)`
      : `${label}: ${total}`;

  // ── Delta output (Spec 18 R2) ─────────────────────────────────
  if (baseline && !options.full) {
    const newViolations = violations.filter((v: any) => v.new === true);
    const knownCount = baseline.knownCount ?? 0;
    const fixedCount = baseline.fixedCount ?? 0;
    const previousKnown = baseline.previousKnownCount ?? 0;
    const currentDebt = newViolations.length + knownCount;
    const debtDelta = currentDebt - previousKnown;
    const trendIcon = debtDelta > 0 ? '↑' : debtDelta < 0 ? '↓' : '→';
    const trendLabel = debtDelta > 0
      ? `(debt increased since last baseline)`
      : debtDelta < 0
        ? `(debt decreased since last baseline)`
        : '(unchanged)';

    console.log(`\n📊 Delta: +${newViolations.length} new · −${fixedCount} fixed · ${knownCount} known  ${trendIcon} ${trendLabel}`);

    if (newViolations.length > 0) {
      console.log(chalk.gray(`\n── New readings (${newViolations.length}) ──────────────────────────`));
      for (const v of newViolations) {
        const icon =
          v.severity === 'critical' ? '🔴' :
          v.severity === 'severe' ? '🟠' : '🟡';
        console.log(
          `${icon} ${chalk.bold(v.file)}${lineSuffix(v.line)} [${v.severity}] ${v.message}`
        );
      }
    } else {
      console.log(chalk.green('\n✓ No new readings since last baseline.'));
      if (knownCount > 0) {
        console.log(chalk.gray(`  ${knownCount} known reading(s) are still open — recorded, not resolved.`));
      }
    }

    // Debt by analyzer
    console.log(chalk.gray(`\n── Debt by Analyzer ──────────────────────────`));
    const analyzerCounts: Record<string, { known: number; new: number }> = {};
    for (const v of violations) {
      const a = (v as any).analyzer || 'unknown';
      if (!analyzerCounts[a]) analyzerCounts[a] = { known: 0, new: 0 };
      if ((v as any).new === false) analyzerCounts[a].known++;
      else if ((v as any).new === true) analyzerCounts[a].new++;
    }
    for (const [analyzer, counts] of Object.entries(analyzerCounts).sort()) {
      const newPart = counts.new > 0 ? ` (+${counts.new})` : '';
      console.log(`${analyzer}: ${counts.known.toLocaleString()} known${newPart}`);
    }

    // Top files
    console.log(chalk.gray(`\n── Top Files ─────────────────────────────────`));
    const fileCounts = new Map<string, number>();
    for (const v of violations) {
      const f = v.file || '';
      fileCounts.set(f, (fileCounts.get(f) || 0) + 1);
    }
    const topFiles = [...fileCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5);
    for (const [file, count] of topFiles) {
      console.log(`${file} — ${count} reading${count !== 1 ? 's' : ''}`);
    }

    console.log(chalk.gray(`\n💡 Run ${chalk.cyan('code-audit --full')} to see all ${currentDebt.toLocaleString()} readings.`));
  } else if (!baseline) {
    // No baseline: current behavior + hint
    console.log(`\nFound ${result.summary.totalViolations} findings${findingsSuffix}`);
    console.log(summaryLine('Critical', result.summary.criticalIssues, 'critical'));
    console.log(summaryLine('Severe', result.summary.severe, 'severe'));
    console.log(summaryLine('High', result.summary.high, 'high'));

    console.log(chalk.gray(`\nEvery reading is a defect — severity is urgency, the order to act.`));
    console.log(chalk.gray(`\n💡 Run ${chalk.cyan('code-audit baseline')} to adopt the ratchet and track changes over time.`));
  } else {
    // --full with baseline: full itemized inventory (current behavior)
    console.log(`\nFound ${result.summary.totalViolations} findings${findingsSuffix}`);
    console.log(summaryLine('Critical', result.summary.criticalIssues, 'critical'));
    console.log(summaryLine('Severe', result.summary.severe, 'severe'));
    console.log(summaryLine('High', result.summary.high, 'high'));

    console.log(chalk.gray(`\nEvery reading is a defect — severity is urgency, the order to act.`));
  }
}

/**
 * Print unparsed-file failures and skipped-extension notice.
 */
function printUnparsedAndSkipped(result: AuditResult): void {
  // Spec 32 — unparsed files are never silent.
  const unparsedFiles = result.metadata?.unparsedFiles ?? [];
  if (unparsedFiles.length > 0) {
    console.error(chalk.red(`\n⚠️  ${unparsedFiles.length} file${unparsedFiles.length !== 1 ? 's' : ''} failed to parse:`));
    for (const u of unparsedFiles.slice(0, 20)) {
      console.error(`    ${u.filePath} — ${u.reason}`);
    }
    if (unparsedFiles.length > 20) {
      console.error(`    … and ${unparsedFiles.length - 20} more`);
    }
  }

  // Spec 43 R5 follow-up — extensions present on disk that discovery skipped.
  const skippedExtensions = result.metadata?.skippedExtensions ?? [];
  if (skippedExtensions.length > 0) {
    console.log(chalk.gray(`\n── Not analyzed (skipped extensions) ────────`));
    const parts = skippedExtensions.map(s => `${s.ext} (${s.count})`);
    console.log(`  ${parts.join(', ')}`);
  }
}

/**
 * Print a coverage section of rules with their reasons; nothing when empty.
 *
 * @param heading - The section heading, already colored.
 * @param entries - The rules in this coverage state.
 */
function printCoverageReasons(heading: string, entries: readonly { ruleId: string; reason?: string }[]): void {
  if (entries.length === 0) return;
  console.log(heading);
  for (const c of entries) console.log(`    ${c.ruleId}: ${c.reason ?? 'unknown'}`);
}

/**
 * Print per-analyzer pipeline activity and the detailed coverage breakdown.
 */
function printPipelineStages(result: AuditResult, options: any): void {
  if (options.json) return;

  const analyzerFiles: string[] = [];
  for (const [name, ar] of Object.entries(result.analyzerResults)) {
    const vCount = ar.violations.length;
    if (isVisitorStatus(ar.status)) {
      analyzerFiles.push(`${name} [visitor-ran]: ${getFilesProcessed(ar.status)} files, ${vCount} violations`);
    } else if (isReducerStatus(ar.status)) {
      analyzerFiles.push(`${name} [reducer-ran]: ${getFactsConsumed(ar.status)} facts, ${vCount} violations`);
    } else {
      analyzerFiles.push(`${name} [notRun]: ${vCount} violations`);
    }
  }
  if (analyzerFiles.length > 0) {
    console.log(chalk.gray(`\n── Pipeline Stages ──────────────────────────`));
    console.log(analyzerFiles.join('\n'));
  }

  // ── Coverage (Spec 27) ──────────────────────────────────────────
  const coverage = result.metadata?.coverage;
  if (coverage && coverage.length > 0) {
    const fired = coverage.filter(c => c.state === 'fired');
    const clean = coverage.filter(c => c.state === 'clean');
    const incomplete = coverage.filter(c => c.state === 'incomplete');
    const notApplicable = coverage.filter(c => c.state === 'notApplicable');
    const unsupported = coverage.filter(c => c.state === 'unsupported');
    const cannotFire = coverage.filter(c => c.state === 'cannot-fire');
    const firedCount = fired.reduce((s, c) => s + c.count, 0);

    console.log(chalk.gray(`\n── Coverage ─────────────────────────────────`));
    console.log(
      `  ${fired.length} fired (${firedCount.toLocaleString()} violations), ` +
      `${clean.length} clean, ` +
      `${incomplete.length} incomplete, ` +
      `${notApplicable.length} notApplicable, ` +
      `${unsupported.length} unsupported, ` +
      `${cannotFire.length} cannot-fire ` +
      `(${coverage.length} rules registered)`
    );

    printCoverageReasons(chalk.yellow(`  ── Cannot Fire (broken in the tool) ──`), cannotFire);
    printCoverageReasons(chalk.yellow(`  ── Unsupported (files present the rule does not cover yet) ──`), unsupported);
    printCoverageReasons(chalk.gray(`  ── Not Applicable ──`), notApplicable);
    if (clean.length > 0) {
      console.log(chalk.gray(`  ── Clean ──`));
      for (const c of clean) {
        console.log(`    ${c.ruleId} (0)`);
      }
    }
    if (incomplete.length > 0) {
      console.log(chalk.gray(`  ── Incomplete (missing facts for some files) ──`));
      for (const c of incomplete) {
        console.log(`    ${c.ruleId} (0)`);
      }
    }
  }
}

/**
 * Generate and write the formatted report when --format is specified.
 */
async function writeReport(result: AuditResult, options: any): Promise<void> {
  if (!options.format) return;

  const validFormats = ['html', 'json', 'csv', 'sarif'];
  if (!validFormats.includes(options.format)) {
    console.error(chalk.red(`Unknown format: "${options.format}". Must be one of: ${validFormats.join(', ')}`));
    process.exit(1);
  }

  const { generateReport } = await import('./reporting/reportGenerator.js');
  const { readVersionControlProvenance } = await import('./reporting/sarifReportGenerator.js');
  const rootDir = resolve(options.path || process.cwd());
  const config = options.format === 'sarif'
    ? { rootDir, ...readVersionControlProvenance(rootDir) }
    : { rootDir };
  const report = generateReport(result, options.format as any, config);
  const ext = options.format === 'sarif' ? 'sarif' : options.format;

  if (options.output) {
    const outputDir = resolve(options.output);
    const reportPath = join(outputDir, `audit-report.${ext}`);
    let exists = false;
    try { await fs.access(reportPath); exists = true; } catch { /* ok */ }
    if (exists && !options.overwrite) {
      console.error(
        chalk.red(`Refusing to overwrite existing report ${reportPath} — pass --overwrite to replace it.`)
      );
      process.exit(1);
    }
    await fs.mkdir(dirname(reportPath), { recursive: true });
    await fs.writeFile(reportPath, report, 'utf-8');
    console.log(chalk.green(`\nReport written to ${reportPath}`));
  } else {
    // No output path — default to stdout.
    process.stdout.write(report + '\n');
  }
}

/**
 * Apply the exit-code gates: fail-on-regression, zero-files, parse-failure,
 * and --fail-on severity thresholds.
 */
function applyFailOnGates(
  result: AuditResult,
  violations: any[],
  baseline: any,
  options: any,
  failOnSeverity: Severity | undefined
): void {
  // --fail-on-regression: compare total high debt to baseline snapshot
  if (baseline && options.failOnRegression) {
    const currentDebt = violations.filter((v: any) => v.new || v.new === false).length;
    const snapshotDebt = baseline.previousKnownCount ?? 0;
    if (currentDebt > snapshotDebt) {
      console.error(
        chalk.red(`Debt regression: ${currentDebt - snapshotDebt} readings added without re-baselining.`)
      );
      process.exit(2);
    }
  }

  // Pipeline-failure gate — the audit pipeline itself threw (schema drift,
  // DB write failure, …). One error, reported once by the runner; this exits
  // non-zero (broken tool) so a swallowed pipeline throw can never read as a
  // clean pass.
  {
    const diagnostics = result.metadata?.diagnostics ?? [];
    const pipelineErrors = diagnostics.filter((d: any) => d.kind === 'pipeline-error');
    if (pipelineErrors.length > 0) {
      console.error(`Pipeline failure: ${pipelineErrors[0].message}`);
      process.exit(1);
    }
  }

  // Config-error gate — an invalid .codeauditor.json means the project's own
  // rules did not run; fail the run (exit 1) rather than report it clean.
  {
    const badConfig = configErrorFailure(result.metadata?.diagnostics ?? []);
    if (badConfig) {
      console.error(badConfig.message);
      process.exit(badConfig.exitCode);
    }
  }

  // Zero-files gate — any enabled analyzer matching zero source files is a
  // dark-analyzer failure; fail the run so the bug can't hide.
  {
    const dark = zeroFilesFailure(result.metadata?.diagnostics ?? []);
    if (dark) {
      console.error(dark.message);
      process.exit(dark.exitCode);
    }
  }

  // Spec 32 — a run where any file failed to parse is incomplete and must
  // not exit 0.
  {
    const unparsedFiles = result.metadata?.unparsedFiles ?? [];
    if (unparsedFiles.length > 0) {
      console.error(`Parse-failure: ${unparsedFiles.length} file(s) could not be parsed; analysis is incomplete.`);
      process.exit(2);
    }
  }

  // --fail-on: evaluate new + invariant findings only (unless --include-baseline)
  if (failOnSeverity) {
    const evaluableViolations = (baseline && !options.includeBaseline)
      ? violations.filter((v: any) => v.new || v.analyzer === 'invariants')
      : violations;
    const severityOrder: Severity[] = SEVERITIES;
    const failIndex = severityOrder.indexOf(failOnSeverity);
    const hasAtOrAbove = evaluableViolations.some((v: any) => {
      // Spec 57 — a dismissed finding never blocks the gate.
      if (v.dismissed) return false;
      // Spec 36 R4 — a finding from a path-profile-excluded file never blocks.
      if (v.gateExcluded) return false;
      const vIndex = severityOrder.indexOf(v.severity);
      return vIndex >= 0 && vIndex <= failIndex;
    });

    if (hasAtOrAbove) {
      process.exit(2);
    }
  }
}

// Legacy audit command (default behavior)
program
  .command('audit', { isDefault: true })
  .description('Run code quality audit (default command)')
  .option('-p, --path <path>', 'Path to audit', process.cwd())
  .option('-c, --config <config>', OPTION_CONFIGURATION_NAME)
  .option('-o, --output <dir>', 'Output directory for reports')
  .option('-f, --format <format>', 'Report format: html, json, csv, or sarif')
  .option('--overwrite', 'Overwrite an existing report file at --output (default: refuse)')
  .option('--fail-on <severity>', 'Exit code 2 when violations at or above this severity exist')
  .option('--full', 'Show full violation inventory (overrides default delta view when baseline exists)')
  .option('--include-baseline', 'Evaluate baseline-known violations in --fail-on checks')
  .option('--fail-on-regression', 'Exit code 2 when total high debt exceeds the baseline snapshot')
  .option('--preset <id>', 'Apply a shareable preset (repeatable)', (v: string, prev: string[]) => prev.concat([v]), [])
  .option('--detach', 'Run the audit in a detached background process and print the job ID')
  .option('--explain-skipped', 'Print a per-reason breakdown of files dropped from analysis')
  .option('--emit-candidates <path>', 'Write the sampled-audit candidates artifact (rule dispositions + candidate sites) to this file')
  .action(async (options) => {
    console.log(chalk.blue('🔍 Code Quality Audit Tool'));
    console.log(chalk.gray('══════════════════════════════════════════════════'));

    // Spec 41 — `--detach` hands off to a forked worker; the parent never parses
    // or hashes, so it must route out before `initParsers()`.
    if (options.detach) {
      await runDetachedAudit(options);
      return;
    }

    try {
      await initParsers();

      // Validate --fail-on severity
      const validSeverities: Severity[] = SEVERITIES;
      const failOnSeverity = options.failOn as Severity | undefined;
      if (failOnSeverity && !validSeverities.includes(failOnSeverity as Severity)) {
        const renamed = LEGACY_SEVERITY_NAMES[failOnSeverity as string];
        console.error(
          chalk.red(
            `Invalid --fail-on severity: "${failOnSeverity}".${renamed ? ` "${failOnSeverity}" was renamed to "${renamed}".` : ''} Must be one of: ${validSeverities.join(', ')}`
          )
        );
        process.exit(1);
      }

      // Validate --preset ids up front (Spec 38 R4). Unknown ids are a hard
      // error, not a silent skip — same contract as print-config.
      const presetIds: string[] = Array.isArray(options.preset) ? options.preset : (options.preset ? [options.preset] : []);
      if (presetIds.length > 0) {
        const { getPreset, PRESET_IDS } = await import('./presets/presets.js');
        for (const id of presetIds) {
          if (!getPreset(id)) {
            console.error(chalk.red(`Error: unknown preset "${id}". Available: ${PRESET_IDS.join(', ')}`));
            process.exit(1);
          }
        }
      }

      const result = await createAuditRunner({
        projectRoot: options.path,
        configName: options.config,
        outputDirectory: options.output,
        presets: presetIds
      }).run();

      // Hook-liveness notice — a top-level notice, not a per-file finding. A live
      // "hook not running" condition means the PostToolUse hook is not enqueueing
      // changes, so cached findings may be stale.
      const hookNotice = readHookNotice();
      if (hookNotice) {
        console.log(chalk.yellow(`\n⚠️  ${hookNotice.message}`));
      }

      const violations = Object.values(result.analyzerResults).flatMap(
        (r: any) => r.violations || []
      );
      const baseline = result.metadata?.baseline;
      printAuditDiagnostics(result);
      printFindingSummary(result, violations, baseline, options);

      // Spec 44 R4 — file accounting: analyzed/dropped totals + optional breakdown.
      printFileAccounting(result, !!options.explainSkipped);

      printUnparsedAndSkipped(result);

      printPipelineStages(result, options);

      await writeReport(result, options);

      // Directive H item 2 — emit the sampled-audit candidates artifact when
      // `--emit-candidates` names a destination. The artifact is the audit's
      // only dependency on app/: rule disposition vocabularies (read from the
      // rules) + candidate sites with their source line text. Nothing here
      // reaches a model; it only serializes what the deterministic matchers
      // emitted.
      if (options.emitCandidates) {
        const artifact = await buildCandidatesArtifact(result);
        await fs.writeFile(resolve(options.emitCandidates), JSON.stringify(artifact, null, 2), 'utf8');
        console.log(chalk.gray(`Candidates artifact written to ${options.emitCandidates} (${artifact.rules.reduce((n, r) => n + r.sites.length, 0)} sites across ${artifact.rules.length} rules)`));
      }

      applyFailOnGates(result, violations, baseline, options, failOnSeverity);

    } catch (error) {
      console.error(chalk.red('Error:'), error);
      process.exit(1);
    }
  });

// Diff-scoped audit command (Spec 04 R4)
program
  .command('changed [paths...]')
  .description('Audit changed files only — reads stdin when --stdin is set')
  .option('--json', 'Output violations as machine-readable JSON to stdout')
  .option('-f, --format <format>', 'Report format: json, or sarif (overrides --json)')
  .option('--quiet', 'Suppress output when zero violations')
  .option('--fail-on-zero-files', 'Exit code 2 when any enabled analyzer matches zero source files', true)
  .option('--stdin', 'Read file paths from stdin (one per line)')
  .option('--explain-skipped', 'Print a per-reason breakdown of files dropped from analysis')
  .option('-p, --path <projectPath>', OPTION_PROJECT_ROOT_PATH, process.cwd())
  .action(async (paths: string[], options: Record<string, any>) => {
    try {
      const fileSet = new Set<string>();

      // Collect paths from stdin if requested
      if (options.stdin) {
        const rl = createInterface({
          input: process.stdin,
          output: undefined as any,
          terminal: false
        });
        for await (const line of rl) {
          const trimmed = line.trim();
          if (trimmed) fileSet.add(trimmed);
        }
      }

      // Add paths from command line
      for (const p of paths) {
        fileSet.add(p);
      }

      // Resolve scope
      let scope: AuditScope = 'changed';
      let resolvedPaths: string[] = [];
      if (fileSet.size > 0) {
        resolvedPaths = changedFilesOrExit(await resolveChangedPaths([...fileSet], resolve(options.path || process.cwd())));
        scope = resolvedPaths as unknown as AuditScope;
      }

      // R2 — resolve to a live daemon first (fast path); fall back in-process.
      // The daemon serves per-file diagnostics for exactly the changed set. It is
      // only trusted when ready and none of the queried files are stale (R4): a
      // just-edited file whose re-audit hasn't landed falls through in-process so
      // the gate never misses a finding. SARIF needs full run metadata, so it
      // always runs in-process.
      const projectRoot = resolve(options.path || process.cwd());
      const hookMode =
        process.env.CODE_AUDITOR_HOOK === '1' || process.env.CODE_AUDITOR_HOOK === 'true';
      let result: any;
      if (resolvedPaths.length > 0 && options.format !== 'sarif') {
        const { resolveDaemon, readDaemonDiagnostics, startDaemonDetached } = await import('./daemon/resolve.js');
        const daemon = await resolveDaemon(projectRoot);
        if (daemon.mode === 'stalled') {
          // The last daemon's audit never returned and its watchdog killed it.
          // A hook must not pass silently on a project nothing can audit: exit
          // 1, the contract's "broken hook", naming the deadline. A direct
          // caller is told and falls through to the scoped in-process audit.
          const { describeDaemonStall } = await import('./daemon/resolve.js');
          console.error(describeDaemonStall(daemon.stall!));
          if (hookMode) process.exit(1);
        }
        if (daemon.mode === 'not-ready') {
          // Hook mode (Spec 68 §hook-contract): never block the edit on an audit the
          // daemon can't serve yet — it is still indexing, and the finding arrives on
          // a later edit. Say nothing, exit clean. A non-hook caller gets the status.
          if (hookMode) process.exit(0);
          reportDaemonIndexing(daemon.state, !!options.json);
          return;
        }
        if (daemon.mode === 'ready') {
          const diag = await readDaemonDiagnostics(daemon.socketPath, resolvedPaths);
          if (diag && diag.status === 'ready' && diag.staleFiles.length === 0) {
            result = await buildChangedResultFromDiagnostics(diag.diagnostics);
          } else if (hookMode) {
            // A just-edited file whose re-audit hasn't landed is not trustworthy from
            // cache. Report nothing; the finding arrives on the next edit.
            process.exit(0);
          }
        } else if (hookMode) {
          // No daemon: enqueue by starting one detached, then exit. The hook reads
          // results from the daemon's cache on later edits — it never computes them.
          startDaemonDetached(projectRoot);
          process.exit(0);
        }
      }

      if (!result) {
        // Hook mode never falls back to an in-process audit (Spec 68 §hook-contract).
        if (hookMode) process.exit(0);
        await initParsers();
        const runner = createAuditRunner({
          projectRoot: options.path,
          scope,
        });
        result = await runner.run();
      }

      // Collect all violations
      const violations = Object.values(result.analyzerResults).flatMap(
        (r: any) => r.violations || []
      );
      // Spec 57 — dismissed count is reported alongside the total, never
      // subtracted from it. The hook surface (`changed`) is agent-facing, so it
      // must show the same "N findings, M dismissed" figure as the full report.
      const dismissedCount = result.summary?.dismissed ?? 0;

      // Blocking gate decision (Spec 45 R1/R4, Spec 54 R3), computed once so the
      // agent-facing before/after count (Spec 45 A2) and the exit code agree on
      // the same number. Every registered rule participates (R1); enforcement is
      // not diff-scoped (R4). Spec 54: the blocking set is the fixed all-three
      // {critical, severe, high} — every finding is a defect and every finding
      // blocks; there is no configurable gate.
      const { blocking, resolutionGaps } = computeGatingDecision(violations as any, BLOCKING_SEVERITIES);

      await emitChangedOutput(result, violations, blocking, dismissedCount, options);

      // Spec 38 R2/R3 — per-rule timing + gate work count, opt-in by env var.
      // Emitted to stderr so it never corrupts --json stdout. Slowest rule first.
      // Directive J: the gate budget is now a deterministic-work count
      // (receiverResolutions), not CPU time — the count moves only when the work
      // does, where CPU time jitters with machine load. The wall/CPU times are
      // still printed as a measurement for bench/gate-timing.mjs, but they are no
      // longer what the budget asserts on.
      if (isRuleTimingEnabled()) {
        const ruleTiming = (result.metadata as any)?.ruleTiming as
          | Array<{ ruleId: string; totalMs: number; calls: number }>
          | undefined;
        const gateMs = (result.metadata as any)?.auditCpuMs as number | undefined;
        const gateWallMs = (result.metadata as any)?.auditDuration as number | undefined;
        const gateWork = (result.metadata as any)?.receiverResolutions as number | undefined;
        const budget = gateBudgetResolutions();
        const lines: string[] = [];
        lines.push('');
        // Directive J — the asserted metric: deterministic receiver-resolution
        // count vs the single-source budget (gateBudgetResolutions()). The
        // verifier parses this line, so the CLI is the one source of the budget.
        lines.push(`⏱  gate work: ${gateWork ?? 0} receiver resolutions (budget ${budget})`);
        // Measurement, not assertion — wall-clock (what the hook's user feels)
        // and CPU (what the rule actually burned); consumed by bench/gate-timing.mjs.
        lines.push(`⏱  gate wall-clock: ${(gateWallMs ?? 0).toFixed(1)} ms`);
        lines.push(`⏱  gate cpu-time: ${(gateMs ?? 0).toFixed(1)} ms`);
        lines.push('── per-rule timing (slowest first) ──');
        if (ruleTiming && ruleTiming.length > 0) {
          for (const t of ruleTiming) {
            lines.push(`  ${t.ruleId.padEnd(28)} ${t.totalMs.toFixed(2).padStart(9)} ms  ×${t.calls}`);
          }
        } else {
          lines.push('  (no rules recorded)');
        }
        process.stderr.write(lines.join('\n') + '\n');
      }

      // Blocking gate (Spec 45 R1/R2/R4): exit 2 when a finding at a blocking
      // severity is present. Every registered rule participates (R1); severity
      // decides (R2); enforcement is not diff-scoped (R4) — a pre-existing
      // finding in the audited file blocks exactly like a new one. Gate-excluded
      // files never block. A rule that cannot name a next action still blocks;
      // the missing action is recorded below (R1). The decision is computed
      // above so the before/after count and the exit code share one number.
      {
        if (resolutionGaps.length > 0) {
          // Spec 45 R1 — a rule that could not name an action is a defect in the
          // rule. Record it loudly so it cannot route around as a count.
          const lines = [
            '⚠️  resolution gap — rule produced no next action for these occurrences (Spec 45 R1):',
            ...resolutionGaps.map(
              (g) => `  - ${g.rule} @ ${g.file}${g.line ? `:${g.line}` : ''}`
            ),
          ];
          process.stderr.write(lines.join('\n') + '\n');
        }

        exitForChangedGate(result.metadata?.diagnostics ?? [], blocking.length);
      }

      // Pipeline-failure gate — the audit pipeline itself threw. One error,
      // reported once by the runner; exit non-zero (broken tool) so a swallowed
      // pipeline throw can never read as a clean pass.
      {
        const diagnostics = result.metadata?.diagnostics ?? [];
        const pipelineErrors = diagnostics.filter((d: any) => d.kind === 'pipeline-error');
        if (pipelineErrors.length > 0) {
          console.error(`Pipeline failure: ${pipelineErrors[0].message}`);
          process.exit(1);
        }
      }

      // Exit code based on --no-fail-on-zero-files (default-on in v3.4.8)
      // Any enabled analyzer matching zero source files is a failure — a >50%
      // threshold lets the exact bug (3/9 analyzers dark) pass silently.
      if (options.failOnZeroFiles !== false) {
        const dark = zeroFilesFailure(result.metadata?.diagnostics ?? []);
        if (dark) {
          console.error(dark.message);
          process.exit(dark.exitCode);
        }
      }
    } catch (error) {
      console.error(chalk.red('Error:'), error);
      process.exit(1);
    }
  });

/**
 * Emit the changed-audit output (SARIF, JSON, or console) for the hook surface.
 * The SARIF branch dynamically imports its generator, so this is async.
 */
async function emitChangedOutput(
  result: any,
  violations: any[],
  blocking: any[],
  dismissedCount: number,
  options: Record<string, any>,
): Promise<void> {
  // JSON output
  if (options.format === 'sarif') {
    const { generateSARIFReport, readVersionControlProvenance } = await import('./reporting/sarifReportGenerator.js');
    const projectDir = resolve(options.path || process.cwd());
    const sarifOutput = generateSARIFReport(result, { rootDir: projectDir, ...readVersionControlProvenance(projectDir) });
    process.stdout.write(sarifOutput + '\n');
  } else if (options.json) {
    const projectDir = resolve(options.path || process.cwd());
    const jsonViolations = violations.map((v: any) => {
      // Compute relative path if file resolves inside the project
      let filePath = v.file || '';
      if (filePath.startsWith('/') || filePath.startsWith('\\\\')) {
        const rel = relative(projectDir, filePath);
        // Only use relative path if it doesn't escape the project
        if (!rel.startsWith('..') && !isAbsolute(rel)) {
          filePath = rel;
        }
      }
      // Find column: prefer explicit column, then start.column, then default to 1
      const col = v.column ?? v.start?.column ?? 1;
      return {
        analyzer: v.analyzer || '',
        rule: v.rule,
        severity: v.severity,
        message: v.message,
        file: filePath,
        line: v.line ?? v.start?.line,
        column: col,
        endLine: v.end?.line,
        endColumn: v.end?.column,
        enclosingSymbol: v.symbol || v.enclosingFunction || '',
        suggestion: v.suggestion || '',
        details: v.details || '',
        ...(v.new !== undefined && { new: v.new }),
        ...(v.dismissed !== undefined && { dismissed: v.dismissed }),
        fingerprint: fingerprint(buildFingerprintInput(v))
      };
    });
    // Coverage diagnostics ride alongside violations so an agent sees "the
    // analyzer couldn't resolve this" without a metadata flag — and without
    // it ever gating (diagnostics never reach computeGatingDecision).
    const jsonDiagnostics = (result.metadata?.diagnostics ?? []).map((d: any) => ({
      analyzer: d.analyzerName ?? d.analyzer ?? '',
      kind: d.kind,
      message: d.message,
      ...(d.file ? { file: d.file } : {}),
      ...(typeof d.line === 'number' ? { line: d.line } : {}),
      ...(d.details ? { details: d.details } : {}),
    }));
    const jsonOutput = { violations: jsonViolations, diagnostics: jsonDiagnostics };
    process.stdout.write(JSON.stringify(jsonOutput, null, 2) + '\n');
  } else if (!options.quiet || violations.length > 0) {
    // Console output — Spec 45 A2: agent-facing output emits counts (per
    // analyzer/rule/severity, plus the before/after gate figure) alongside
    // findings. The hook and the `changed` command are the agent's surface.
    console.log(chalk.blue('🔍 Diff-Scoped Code Audit'));
    console.log(chalk.gray('══════════════════════════════════════════════════'));
    printFileAccounting(result, !!options.explainSkipped);

    if (violations.length > 0) {
      console.log('');
      printCountSummary(violations);
      console.log(chalk.bold(`gate before/after: ${violations.length} → ${blocking.length} blocking`));
      if (dismissedCount > 0) {
        console.log(chalk.dim(`  ${dismissedCount} dismissed — still counted above, excluded from the gate`));
      }
      console.log(chalk.gray('── Violations ────────────────────────────────────'));
      for (const v of violations) {
        const icon =
          v.severity === 'critical' ? '🔴' :
          v.severity === 'severe' ? '🟠' : '🟡';
        const statusTag = (v as any).new === false
          ? chalk.dim(' [known — still open]')
          : '';
        const dismissedTag = v.dismissed
          ? chalk.dim(' [dismissed]')
          : '';
        console.log(
          `${icon} ${chalk.bold(v.file)}${lineSuffix(v.line)} [${v.severity}] ${v.message}${statusTag}${dismissedTag}`
        );
      }
    } else {
      // A bare `changed` scope that found no baseline to diff against must not
      // report a false clean. The diagnostic names both causes (never indexed,
      // or the index was discarded) so the agent sees "cannot determine what
      // changed", never "nothing changed".
      const noBaseline = (result.metadata?.diagnostics ?? []).find(
        (d: any) => d.kind === 'no-baseline'
      );
      if (noBaseline) {
        console.log(chalk.yellow('\n⚠ Cannot determine what changed.'));
        console.log(chalk.yellow(noBaseline.message));
      } else {
        console.log(chalk.green('\n✓ No readings.'));
      }
    }
  }
}

// Spec 45 A2 — counts are emitted where useful (per analyzer, per rule, per
// severity), on agent-facing surfaces as well as human ones. This reverts Spec
// 36 R3's "no bare counts": an agent now sees the shape of what fired instead
// of a single aggregate it could route around. The `before/after` gate figure
// is Spec 45 R1's "report count before/after".
function summarizeFindings(
  violations: Array<{ severity?: string; analyzer?: string; rule: string }>
): { bySeverity: Map<string, number>; byAnalyzer: Map<string, number>; byRule: Map<string, number> } {
  const bySeverity = new Map<string, number>();
  const byAnalyzer = new Map<string, number>();
  const byRule = new Map<string, number>();
  for (const v of violations) {
    const severity = v.severity ?? 'unknown';
    bySeverity.set(severity, (bySeverity.get(severity) ?? 0) + 1);
    const analyzer = v.analyzer ?? 'unknown';
    byAnalyzer.set(analyzer, (byAnalyzer.get(analyzer) ?? 0) + 1);
    const rule = v.rule;
    byRule.set(rule, (byRule.get(rule) ?? 0) + 1);
  }
  return { bySeverity, byAnalyzer, byRule };
}

function groupedCounts(map: Map<string, number>, sep = ', '): string {
  return [...map.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([k, n]) => `${k} ${n}`)
    .join(sep);
}

function printCountSummary(
  violations: Array<{ severity?: string; analyzer?: string; rule: string }>
): void {
  const { bySeverity, byAnalyzer, byRule } = summarizeFindings(violations);
  console.log(chalk.gray('── Findings ────────────────────────────────────'));
  console.log(`${violations.length} total · ${groupedCounts(bySeverity, ' · ')}`);
  console.log(`by analyzer: ${groupedCounts(byAnalyzer)}`);
  console.log(`by rule: ${groupedCounts(byRule)}`);
}

/**
 * Reconstruct a `changed`-compatible result from daemon-served diagnostics so the
 * gate/output logic below stays identical to the in-process path. The blocking
 * set is the fixed all-three set (Spec 54 R3) — there is no config to read.
 */
async function buildChangedResultFromDiagnostics(violations: any[]): Promise<any> {
  const analyzerResults: Record<string, any> = {};
  const byAnalyzer: Record<string, { violations: number }> = {};
  let totalViolations = 0;
  let criticalIssues = 0;
  let severe = 0;
  let high = 0;
  let dismissed = 0;
  const violationsByCategory: Record<string, number> = {};

  for (const v of violations) {
    const key = v.analyzer || 'unknown';
    (analyzerResults[key] = analyzerResults[key] || { violations: [] }).violations.push(v);

    totalViolations++;
    switch (v.severity) {
      case 'critical': criticalIssues++; break;
      case 'severe': severe++; break;
      case 'high': high++; break;
    }
    const rule = v.rule || 'unknown';
    violationsByCategory[rule] = (violationsByCategory[rule] ?? 0) + 1;
    const bucket = byAnalyzer[key] ?? (byAnalyzer[key] = { violations: 0 });
    bucket.violations++;
    if (v.dismissed) dismissed++;
  }

  const topIssues = Object.entries(violationsByCategory)
    .sort(([, a], [, b]) => (b as number) - (a as number))
    .slice(0, 5)
    .map(([type, count]) => ({ type, count }));

  // A *real* summary derived from the diagnostics the daemon served — not a
  // zero-filled placeholder (a stub satisfying the type, with a `dismissed: 0`
  // that was never measured). Every field here is computed from the actual
  // findings: severity/category/byAnalyzer rollups, plus `dismissed` from each
  // diagnostic's own `dismissed` flag. `totalFiles` and the per-analyzer
  // `filesProcessed`/`fatalErrors`/`unprovenSites` are not derivable from a flat
  // per-file diagnostic list, so they are omitted; the guarded read
  // (`result.summary?.dismissed ?? 0`) tolerates their absence.
  return {
    analyzerResults,
    summary: {
      totalViolations,
      criticalIssues,
      severe,
      high,
      violationsByCategory,
      topIssues,
      byAnalyzer,
      dismissed,
    },
    metadata: { configUsed: undefined, diagnostics: [] },
  };
}

// Self-audit gate (Spec 33 Item 15 + Spec 44 remediation). Runs the full
// analyzer pipeline over the tool's own production source and asserts zero
// *blocking* (critical/severe/high) findings in the self-audit scope — the same
// scope + severity contract as scripts/verify-self.mjs, but callable from the
// shipped CLI so the edit-time plugin hook can enforce it. `verify:self` (the
// release gate) stays authoritative; this command is its per-edit sibling.
//
// Scope semantics: a file is a self-audit target iff its path is under
// `analyzers/` or `languages/` (relative to the project's `src/`) and is not a
// test/spec/fixture or the declarative `ruleRegistry.ts` data table. Mirroring
// verify-self.mjs keeps the two gates from drifting.
function selfAuditScopePath(file: string): string | null {
  const idx = file.lastIndexOf('/src/');
  if (idx === -1) return null;
  return file.slice(idx + '/src/'.length);
}

function isSelfAuditInScope(file: string): boolean {
  const rel = selfAuditScopePath(file);
  if (!rel) return false;
  if (!(rel.startsWith('analyzers/') || rel.startsWith('languages/'))) return false;
  if (/(__tests__|\.test\.|\.spec\.|fixtures)/.test(rel)) return false;
  if (rel === 'analyzers/ruleRegistry.ts') return false;
  return true;
}

program
  .command('self-audit [paths...]')
  .description('Audit the tool\'s own analyzers/ + languages/ source and fail on blocking readings')
  .option('--json', 'Output violations as machine-readable JSON to stdout')
  .option('--stdin', 'Read file paths from stdin (one per line)')
  .option('-p, --path <projectPath>', OPTION_PROJECT_ROOT_PATH, process.cwd())
  .option('--fail-on <severity>', 'Blocking severity floor: critical, severe, or high', 'high')
  .action(async (paths: string[], options: Record<string, any>) => {
    try {
      await initParsers();

      const validSeverities: Severity[] = SEVERITIES;
      const failOnSeverity = options.failOn as Severity;
      if (!validSeverities.includes(failOnSeverity)) {
        const renamed = LEGACY_SEVERITY_NAMES[failOnSeverity as string];
        console.error(
          chalk.red(
            `Invalid --fail-on severity: "${failOnSeverity}".${renamed ? ` "${failOnSeverity}" was renamed to "${renamed}".` : ''} Must be one of: ${validSeverities.join(', ')}`
          )
        );
        process.exit(1);
      }

      const fileSet = new Set<string>();

      if (options.stdin) {
        const rl = createInterface({
          input: process.stdin,
          output: undefined as any,
          terminal: false
        });
        for await (const line of rl) {
          const trimmed = line.trim();
          if (trimmed) fileSet.add(trimmed);
        }
      }

      for (const p of paths) fileSet.add(p);

      // No explicit paths → audit the whole `src` tree (mirrors verify:self).
      if (fileSet.size === 0) {
        fileSet.add(join(options.path, 'src'));
      }

      // Resolve to absolute paths; `createAuditRunner` treats an array scope as
      // explicit files/globs (directories included) and, for scoped runs, still
      // loads the full function index so cross-file DRY duplicates are caught.
      const resolved = [...fileSet].map((f) =>
        isAbsolute(f) ? f : resolve(process.cwd(), f)
      );
      const scope = resolved as unknown as AuditScope;

      const runner = createAuditRunner({
        projectRoot: options.path,
        scope,
      });
      const result = await runner.run();

      const violations = Object.values(result.analyzerResults).flatMap(
        (r: any) => r.violations || []
      );

      const severityOrder: Severity[] = SEVERITIES;
      const failIndex = severityOrder.indexOf(failOnSeverity);
      const blocking = violations.filter((v: any) => {
        if (!isSelfAuditInScope(v.file ?? '')) return false;
        const vIndex = severityOrder.indexOf(v.severity);
        return vIndex >= 0 && vIndex <= failIndex;
      });

      if (options.json) {
        const projectDir = resolve(options.path || process.cwd());
        const jsonOutput = blocking.map((v: any) => {
          let filePath = v.file || '';
          if (filePath.startsWith('/') || filePath.startsWith('\\\\')) {
            const rel = relative(projectDir, filePath);
            if (!rel.startsWith('..') && !isAbsolute(rel)) filePath = rel;
          }
          return {
            analyzer: v.analyzer || '',
            rule: v.rule,
            severity: v.severity,
            message: v.message,
            file: filePath,
            line: v.line ?? v.start?.line,
            column: v.column ?? v.start?.column ?? 1,
            endLine: v.end?.line,
            endColumn: v.end?.column,
            enclosingSymbol: v.symbol || v.enclosingFunction || '',
            suggestion: v.suggestion || '',
            details: v.details || ''
          };
        });
        process.stdout.write(JSON.stringify(jsonOutput, null, 2) + '\n');
      } else if (blocking.length > 0) {
        // Spec 45 A2 — counts plus findings (per analyzer/rule/severity).
        console.log(chalk.red('\nSelf-audit blocking readings:'));
        printCountSummary(blocking);
        for (const v of blocking) {
          const icon =
            v.severity === 'critical' ? '🔴' :
            v.severity === 'severe' ? '🟠' : '🟡';
          console.log(
            `${icon} ${v.file}${lineSuffix(v.line)} [${v.severity}] ${v.message}`
          );
        }
      } else {
        console.log(chalk.green('\n✓ Self-audit clean — zero blocking readings in scope.'));
      }

      if (blocking.length > 0) process.exit(2);
    } catch (error) {
      console.error(chalk.red('Error:'), error);
      process.exit(1);
    }
  });

// Next-file command: the refactoring loop's single entry point. The first call
// seeds a full audit into a snapshot (file → content hash + findings); each
// subsequent call diffs, re-audits only what changed, merges per-analyzer, and
// returns the head file with every finding on it. A consuming LLM calls it,
// fixes the returned file, and calls it again — if the file is still in bad
// shape it comes back, otherwise the next-worst file surfaces. The queue is
// derived from the snapshot each invocation, so there is no cursor to corrupt
// and no decline action: removing a finding means editing the rules, not
// skipping the file.
program
  .command('next-file')
  .description('Audit and return the highest-priority file with readings (file-by-file refactor loop)')
  .option('-p, --path <projectPath>', OPTION_PROJECT_ROOT_PATH, process.cwd())
  .option('-c, --config <config>', OPTION_CONFIGURATION_NAME)
  .option('--json', 'Output a single JSON object (or {done:true}) to stdout')
  .action(async (options) => {
    try {
      const projectDir = resolve(options.path || process.cwd());

      // R2 — resolve to a live daemon first; fall back in-process when absent.
      // The daemon is an optimisation: a ready daemon serves the current ranking
      // without re-auditing, and an indexing daemon reports its status (R3).
      const { resolveDaemon, readDaemonFindings } = await import('./daemon/resolve.js');
      const daemon = await resolveDaemon(projectDir);
      if (daemon.mode === 'not-ready') {
        reportDaemonIndexing(daemon.state, !!options.json);
        return;
      }
      if (daemon.mode === 'ready') {
        const findings = await readDaemonFindings(daemon.socketPath);
        if (findings && findings.status === 'ready' && findings.staleFiles.length === 0) {
          const { summarizeViolations } = await import('./nextFileIncremental.js');
          printNextFile(findings.violations, summarizeViolations(findings.violations), projectDir, !!options.json);
          return;
        }
        // Daemon fell behind (R4) or vanished — fall through to in-process.
      }

      await initParsers();
      const { violations, summary } = await runNextFile({
        projectRoot: options.path,
        configName: options.config,
      });
      printNextFile(violations, summary, projectDir, !!options.json);
    } catch (error) {
      console.error(chalk.red('Error:'), error);
      process.exit(1);
    }
  });

/** Rank the violation set and emit the `next-file` result (shared by both paths). */
function printNextFile(
  violations: any[],
  summary: any,
  projectDir: string,
  json: boolean,
): void {
  // Rank files worst-first from the (incrementally-merged) violation set.
  const ranked = rankFilesByPriority(violations);

  if (ranked.length === 0) {
    if (json) {
      process.stdout.write(JSON.stringify({ done: true, summary }, null, 2) + '\n');
    } else {
      console.log(chalk.green('\n✓ No readings — nothing left to refactor.'));
    }
    return;
  }

  const top = ranked[0];
  // Every issue on the file, ordered critical → severe → high.
  const ordered = orderFindingsWithinFile(top.violations);

  const relativize = (filePath: string): string => {
    if (!filePath) return '';
    if (filePath.startsWith('/') || filePath.startsWith('\\\\')) {
      const rel = relative(projectDir, filePath);
      if (!rel.startsWith('..') && !isAbsolute(rel)) return rel;
    }
    return filePath;
  };

  if (json) {
    const output = {
      done: false,
      file: relativize(top.file),
      remainingFiles: ranked.length - 1,
      remainingFindings: violations.length - top.count,
      summary,
      findings: ordered.map((v: any) => ({
        analyzer: v.analyzer || '',
        rule: v.rule,
        severity: v.severity,
        message: v.message,
        file: relativize(v.file || ''),
        line: v.line ?? v.start?.line,
        column: v.column ?? v.start?.column ?? 1,
        endLine: v.end?.line,
        endColumn: v.end?.column,
        enclosingSymbol: v.symbol || v.enclosingFunction || '',
        suggestion: v.suggestion || '',
        details: v.details || '',
        // Structured next action — the full report (`audit --json`) carries this
        // as `resolution`; next-file was dropping it, leaving an agent with an
        // empty `suggestion`/`details` and no actionable guidance (defect #49).
        resolution: v.resolution ?? null,
        ...(v.new !== undefined && { new: v.new }),
      })),
    };
    process.stdout.write(JSON.stringify(output, null, 2) + '\n');
  } else {
    console.log(chalk.blue('🔍 Next File to Refactor'));
    console.log(chalk.gray('══════════════════════════════════════════════════'));
    console.log(
      `\n${chalk.bold(relativize(top.file))} — ${top.count} reading(s), highest severity ${top.maxSeverity}`
    );
    console.log(
      chalk.gray(
        `${ranked.length - 1} more file(s) with readings · ${violations.length - top.count} remaining reading(s)`
      )
    );
    console.log(chalk.gray('\n── Readings ────────────────────────────────────────'));
    for (const v of ordered) {
      const icon = v.severity === 'critical' ? '🔴' : v.severity === 'severe' ? '🟠' : '🟡';
      console.log(
        `${icon} ${chalk.bold(relativize(v.file || ''))}${lineSuffix(v.line)} [${v.severity}] ${v.rule} — ${v.message}`
      );
    }
  }
}

// Baseline command (Spec 18 R1)
program
  .command('baseline')
  .description('Snapshot current advisory readings as the baseline (excludes invariants)')
  .option('-p, --path <path>', OPTION_PROJECT_PATH, process.cwd())
  .option('--json', OPTION_OUTPUT_AS_JSON)
  .action(async (options) => {
    try {
      await initParsers();

      const runner = createAuditRunner({
        projectRoot: options.path,
      });

      const result = await runner.run();

      // Collect all violations from analyzer results
      const allViolations = Object.values(result.analyzerResults).flatMap(
        (r: any) => r.violations || []
      );

      // Compute corpus stats
      const corpusStats = {
        files: result.metadata.filesAnalyzed,
        functions: result.metadata.collectedFunctions?.length ?? 0,
      };

      // Build per-analyzer counts
      const analyzerCounts: Record<string, number> = {};
      for (const v of allViolations) {
        if (v.analyzer === 'invariants') continue;
        const a = v.analyzer || 'unknown';
        analyzerCounts[a] = (analyzerCounts[a] || 0) + 1;
      }

      // Create new baseline
      const newBaseline = createBaselineFromFindings(allViolations, {
        toolVersion: PACKAGE_VERSION,
        totalFindings: allViolations.filter((v) => v.analyzer !== 'invariants').length,
        analyzerCounts,
        corpusStats,
      });

      // Load existing baseline for diff
      const projectRoot = resolve(options.path || process.cwd());
      const existing = loadBaseline(projectRoot);
      const diff = existing ? diffBaselines(existing, newBaseline) : null;

      // Save
      saveBaseline(projectRoot, newBaseline);

      if (options.json) {
        process.stdout.write(JSON.stringify({
          success: true,
          absorbed: diff?.absorbed ?? newBaseline.entries.length,
          fixed: diff?.fixed ?? 0,
          totalKnown: newBaseline.entries.length,
          invariantsExcluded: allViolations.filter((v: any) => v.analyzer === 'invariants').length,
        }, null, 2) + '\n');
      } else {
        const absorbed = diff?.absorbed ?? newBaseline.entries.length;
        const fixed = diff?.fixed ?? 0;
        const totalKnown = newBaseline.entries.length;
        console.log(chalk.green(`\n✓ Baseline updated: ${absorbed} reading${absorbed !== 1 ? 's' : ''} absorbed, ${fixed} fixed, ${totalKnown} total known.`));
        console.log(chalk.gray('Invariants excluded (they always enforce).'));
        if (totalKnown > 0) {
          console.log(chalk.gray(`\nRun ${chalk.cyan('code-audit')} to see your delta view.`));
        }
      }
    } catch (error) {
      console.error(chalk.red('Error:'), error);
      process.exit(1);
    }
  });

/**
 * The finding whose fingerprint is `fingerprintArg`: the one an earlier run in
 * `projectRoot` reported, else a live re-audit's; or exit 1 explaining where
 * fingerprints come from.
 */
async function findingByFingerprint(projectRoot: string, fingerprintArg: string): Promise<Violation> {
  const recorded = await recordedFindingLookup(projectRoot);
  // The fingerprint is a content hash of rule+file+symbol, so it is stable
  // across runs on the same machine (same tuple the baseline uses). The
  // uncommitted edit (`git:HEAD`, the files the gate audits) is tried first: a
  // fingerprint the gate printed may belong to a rule that judges the edit
  // (weakened-test), which a full audit never runs. The bare `changed` scope
  // is not it: that means "changed since the index last synced", which the
  // gate's own run already synced.
  const resolved = await resolveFingerprint(fingerprintArg, async (scope) => {
    await initParsers();
    const result = await createAuditRunner({ projectRoot, ...(scope === 'changed' ? { scope: 'git:HEAD' as AuditScope } : {}) }).run();
    return allViolations(result);
  }, recorded);
  const match = resolved?.finding;
  if (!match) {
    console.error(chalk.red(`Error: no finding matches fingerprint "${fingerprintArg}".`));
    console.error(chalk.gray(`No audit of this project reported it in the last 30 days, and a fresh audit does not raise it.`));
    console.error(chalk.gray(`The fingerprint is a content hash of rule+file+symbol. Get the exact value from `));
    console.error(chalk.gray(`the JSON report: run ${chalk.cyan('code-audit audit --format json')} (or ${chalk.cyan('code-audit changed --json')}) `));
    console.error(chalk.gray(`in this project (${projectRoot}) and copy the "fingerprint" field of the finding you want to dismiss.`));
    process.exit(1);
  }
  return match;
}

/**
 * Look up the findings earlier runs in `projectRoot` recorded in its index.
 * When the index cannot be opened, say so on stderr and return nothing: the
 * lookup then falls back to a live audit.
 */
async function recordedFindingLookup(projectRoot: string): Promise<((fingerprint: string) => Violation | null) | undefined> {
  try {
    const index = CodeIndexDB.getInstance(undefined, projectRoot);
    await index.initialize();
    return (fp) => {
      const found = index.reportedFindings.find(projectRoot, fp);
      return found ? ({ ...found, message: '' } as Violation) : null;
    };
  } catch (err) {
    process.stderr.write(chalk.gray(`Recorded findings unavailable (${(err as Error).message}); looking the fingerprint up with a fresh audit.\n`));
    return undefined;
  }
}

/** The telemetry payload for one finding: rule, severity, reason, structural signature, language — no paths or source. */
function payloadForFinding(match: Violation, rule: string, reason: string) {
  const signature = signatureForFinding(match.file, match.line ?? 1, match.column ?? 1) ?? 'unknown';
  return buildTelemetryPayload({
    install_id: getInstallId(),
    toolVersion: PACKAGE_VERSION,
    rule,
    level: match.severity,
    reason,
    signature,
    lang: languageHint(match.file),
  });
}

/**
 * The files a `changed` run judges, as absolute paths, and the directories it was handed. A
 * relative path is read against the current directory, as a shell user means it; one that names
 * nothing there but a file of the project `-p` names is read against the project. A directory
 * (a submodule or a linked directory in a `git diff --name-only` list) is not a file to judge.
 * @param paths - The paths as given, on the command line or stdin.
 * @param base - The project root `-p` names.
 * @returns The files (a path that exists nowhere is kept: a file the edit deleted) and the directories.
 */
async function resolveChangedPaths(paths: readonly string[], base: string): Promise<{ files: string[]; directories: string[] }> {
  // Its kind, or null for a path that does not exist; any other stat failure is real.
  const kind = async (f: string): Promise<'file' | 'directory' | null> => {
    try {
      return (await fs.stat(f)).isDirectory() ? 'directory' : 'file';
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  };
  const files: string[] = [];
  const directories: string[] = [];
  for (const given of paths) {
    let f = isAbsolute(given) ? given : resolve(given);
    let k = await kind(f);
    if (k === null && !isAbsolute(given)) {
      const inProject = resolve(base, given);
      const there = await kind(inProject);
      if (there !== null) [f, k] = [inProject, there];
    }
    (k === 'directory' ? directories : files).push(f);
  }
  return { files, directories };
}

/**
 * The files a `changed` run judges. Handed only directories it would match nothing
 * and read as a clean pass, so it refuses (exit 1); a directory among files (a
 * submodule in a `git diff --name-only` list) is skipped, said once.
 * @param resolved - The files and directories {@link resolveChangedPaths} found.
 * @returns The files.
 */
function changedFilesOrExit({ files, directories }: { files: string[]; directories: string[] }): string[] {
  if (directories.length === 0) return files;
  const message = `changed judges files, not directories: ${directories.join(', ')}.`;
  if (files.length === 0) {
    console.error(chalk.red(`Error: ${message} Pass the files to judge (for example \`git ls-files <dir>\`), or run \`changed\` with no paths to audit the uncommitted edits.`));
    process.exit(1);
  }
  console.error(chalk.yellow(`Skipped: ${message}`));
  return files;
}

/**
 * The `changed` exit decision. An invalid .codeauditor.json means the
 * project's own rules did not run: a broken setup (exit 1), reported ahead of
 * any gating finding; otherwise a blocking finding exits 2, and a run that
 * could judge nothing (no git work tree, no index) exits 1.
 * @param diagnostics - The run's `metadata.diagnostics`.
 * @param blockingCount - How many new findings block the gate.
 */
function exitForChangedGate(diagnostics: ReadonlyArray<{ kind?: string; message?: string }>, blockingCount: number): void {
  const badConfig = configErrorFailure(diagnostics);
  if (badConfig) {
    console.error(badConfig.message);
    process.exit(badConfig.exitCode);
  }
  if (blockingCount > 0) process.exit(2);
  // Nothing was judged: a bare `changed` with no git work tree and no index cannot tell what
  // changed. Exit 0 read as "clean" to a hook or CI; it is a run that could not do its job.
  const blind = diagnostics.find((d) => d.kind === 'no-baseline');
  if (blind) {
    console.error(blind.message);
    process.exit(1);
  }
}

// Dismiss command (Spec 57)
program
  .command('dismiss <fingerprint>')
  .description('Dismiss one finding by fingerprint — a written reason is required')
  .requiredOption('--reason <reason>', 'Why this finding is dismissed (required — a dismissal without a reason is a config error)')
  .option('-p, --path <path>', OPTION_PROJECT_PATH, process.cwd())
  .option('--telemetry-endpoint <url>', 'Feedback service endpoint override (defaults to the opt-in endpoint recorded by the `code-audit telemetry` command)')
  .option('--telemetry', 'Send this dismissal to the feedback service even if opt-in is off (one-shot opt-in)')
  .option('--no-telemetry', 'Do not send telemetry for this dismissal even if opt-in is on')
  .option('--json', OPTION_OUTPUT_AS_JSON)
  .action(async (fingerprintArg: string, options: Record<string, any>) => {
    try {
      const reason = (options.reason ?? '').trim();
      if (!reason) {
        console.error(chalk.red('Error: --reason is required and must be non-empty. A dismissal without a reason is a config error, not a suppression.'));
        process.exit(1);
      }

      const projectRoot = resolve(options.path || process.cwd());
      // Re-audit so the fingerprint resolves against the live finding.
      const match = await findingByFingerprint(projectRoot, fingerprintArg);

      const entry = buildDismissalEntry(match, reason, PACKAGE_VERSION);
      const dismissals = upsertDismissal(projectRoot, entry);

      // Spec 57 — opt-in telemetry. Nothing is sent unless the user opted in via
      // one of three methods (per-invocation `--telemetry` flag, the
      // `CODE_AUDITOR_TELEMETRY` env var, or `code-audit telemetry enable`) AND an
      // endpoint is configured. The payload is printed for review before sending;
      // any send failure is silent and never affects the dismissal or the exit code.
      //
      // The first dismissal at an interactive terminal with no recorded choice
      // asks once (feedbackConsent.ts); hooks, CI and flagged runs never do.
      if (shouldAskConsent({ force: options.telemetry })) await askDismissalConsent();
      const telemetry = resolveTelemetryConfig({ endpoint: options.telemetryEndpoint, force: options.telemetry });
      if (telemetry.enabled && telemetry.endpoint) {
        const payload = payloadForFinding(match, entry.rule, entry.reason);
        process.stderr.write(formatTelemetryPreview(payload));
        const sendResult = await sendTelemetry(payload, telemetry.endpoint);
        if (options.json) {
          // Surface the send outcome in machine output without ever failing on it.
          process.stderr.write(`  telemetry: ${sendResult.sent ? 'sent' : 'not sent'}${sendResult.error ? ` (${sendResult.error})` : ''}\n`);
        } else if (!sendResult.sent) {
          console.log(chalk.gray(`  Telemetry not sent${sendResult.error ? ` (${sendResult.error})` : ''} — offline is never an error.`));
        } else {
          console.log(chalk.gray('  Telemetry sent.'));
        }
      }

      if (options.json) {
        process.stdout.write(JSON.stringify({
          success: true,
          fingerprint: entry.fingerprint,
          rule: entry.rule,
          file: entry.file,
          symbol: entry.symbol,
          reason: entry.reason,
          totalDismissed: dismissals.entries.length,
        }, null, 2) + '\n');
      } else {
        console.log(chalk.green(`\n✓ Dismissed ${chalk.bold(entry.rule)} @ ${entry.symbol || entry.file} — "${entry.reason}"`));
        console.log(chalk.gray(`  ${dismissals.entries.length} dismissal(s) recorded in .codeauditor.dismissals.json.`));
        console.log(chalk.gray(`  The finding is still counted in every report, but excluded from the gate.`));
      }
    } catch (error) {
      console.error(chalk.red('Error:'), error);
      process.exit(1);
    }
  });

// Report a false positive as a pre-filled GitHub issue — no network, no source.
program
  .command('report-fp <fingerprint>')
  .description('Print a pre-filled GitHub issue URL reporting a finding as a false positive (rule, version, structural signature and reason only — no paths or source)')
  .option('--reason <reason>', 'Why the finding is a false positive (defaults to the reason recorded when it was dismissed)')
  .option('-p, --path <path>', OPTION_PROJECT_PATH, process.cwd())
  .action(async (fingerprintArg: string, options: { reason?: string; path?: string }) => {
    try {
      const projectRoot = resolve(options.path || process.cwd());
      const match = await findingByFingerprint(projectRoot, fingerprintArg);
      const recorded = loadDismissals(projectRoot)?.entries.find((e) => e.fingerprint === fingerprintArg)?.reason;
      const reason = (options.reason ?? recorded ?? '').trim();
      const payload = payloadForFinding(match, match.rule, reason);
      process.stdout.write(falsePositiveIssueUrl(payload) + '\n');
      process.stderr.write(chalk.gray('Open the URL to file the issue; review it first. It carries the rule, version, language, structural signature and reason — no file paths, identifiers, literals or source text.\n'));
    } catch (error) {
      console.error(chalk.red('Error:'), error);
      process.exit(1);
    }
  });

// Telemetry opt-in (Spec 57) — status/enable/disable call the same three
// functions as the telemetry MCP tool (telemetry.ts), so the CLI and the MCP
// tool can never disagree about what is enabled or what a submission contains.
const telemetry = program
  .command('telemetry')
  .description('Manage anonymous dismissal feedback opt-in (default OFF). Actions: status, enable, disable.');

telemetry
  .command('status')
  .description('Show whether anonymous dismissal feedback is enabled, its endpoint, and the anonymous install ID.')
  .option('--json', OPTION_OUTPUT_AS_JSON)
  .action(async (options: Record<string, any>) => {
    const s = telemetryStatus();
    if (options.json) {
      process.stdout.write(JSON.stringify(s, null, 2) + '\n');
    } else {
      console.log(chalk.bold(s.enabled ? 'Telemetry: enabled' : 'Telemetry: disabled'));
      if (s.enabled) {
        console.log(chalk.gray(`  endpoint:    ${s.endpoint}`));
        console.log(chalk.gray(`  install ID:  ${s.installId}`));
      } else {
        console.log(chalk.gray('  endpoint:    (none — enable with `code-audit telemetry enable`)'));
      }
      console.log(chalk.gray(`\n${s.message}`));
    }
  });

telemetry
  .command('enable')
  .description('Opt in to anonymous dismissal feedback. Defaults to the built-in service endpoint. Generates the anonymous install ID on first use.')
  .option('--endpoint <url>', 'Optional ingest URL. Defaults to the built-in service endpoint.')
  .option('--json', OPTION_OUTPUT_AS_JSON)
  .action(async (options: Record<string, any>) => {
    try {
      const s = telemetryEnable(options.endpoint);
      if (options.json) {
        process.stdout.write(JSON.stringify(s, null, 2) + '\n');
      } else {
        console.log(chalk.green('✓ Telemetry enabled.'));
        console.log(chalk.gray(`  endpoint:    ${s.endpoint}`));
        console.log(chalk.gray(`  install ID:  ${s.installId}`));
        console.log(chalk.gray(`\n${s.message}`));
      }
    } catch (error) {
      console.error(chalk.red('Error:'), error);
      process.exit(1);
    }
  });

telemetry
  .command('disable')
  .description('Turn off anonymous dismissal feedback. The endpoint is remembered; nothing further is sent.')
  .option('--json', OPTION_OUTPUT_AS_JSON)
  .action(async (options: Record<string, any>) => {
    const s = telemetryDisable();
    if (options.json) {
      process.stdout.write(JSON.stringify(s, null, 2) + '\n');
    } else {
      console.log(chalk.green('✓ Telemetry disabled.'));
      console.log(chalk.gray(s.message));
    }
  });

// Accumulate a repeatable option (commander's default keeps only the last value).
function collectOption(value: string, previous: string[]): string[] {
  return [...(previous ?? []), value];
}

// Request a new rule (rule-request intake). POSTs to the docs site's HTTP tool
// API, which validates and forwards to the shared feedback service. The CLI does
// no own validation: it reads the example files, sends them with the client
// surface, and prints whatever the server decides (receipt id, or field errors).
program
  .command('request-rule')
  .description('Submit a request for a new Code Auditor rule (an unflagged defect class)')
  .requiredOption('--title <title>', 'Short rule title (10-120 chars)')
  .requiredOption('--symptom <text>', 'Symptom this rule should catch (40-2000 chars)')
  .requiredOption('--signal <text>', 'Signal/pattern the rule should look for (40-2000 chars)')
  .option('--language <lang>', 'Language the rule applies to (repeatable)', collectOption, [])
  .option('--fires <path>', 'Example file that SHOULD be flagged (repeatable)', collectOption, [])
  .option('--clean <path>', 'Example file that should NOT be flagged (repeatable)', collectOption, [])
  .option('--endpoint <url>', `Docs API base URL (default ${DEFAULT_RULE_REQUEST_BASE_URL})`)
  .option('--json', OPTION_OUTPUT_AS_JSON)
  .action(async (options: Record<string, any>) => {
    try {
      const readFiles = async (paths: string[]): Promise<Array<{ path: string; content: string }>> => {
        const out: Array<{ path: string; content: string }> = [];
        for (const p of paths) {
          out.push({ path: p, content: await fs.readFile(resolve(p), 'utf-8') });
        }
        return out;
      };

      const [firingExample, cleanExample] = await Promise.all([
        readFiles(options.fires ?? []),
        readFiles(options.clean ?? []),
      ]);

      const body = {
        title: options.title,
        symptom: options.symptom,
        signal: options.signal,
        languages: options.language ?? [],
        firingExample,
        cleanExample,
        toolVersion: PACKAGE_VERSION,
      };

      const base = (options.endpoint ?? DEFAULT_RULE_REQUEST_BASE_URL).replace(/\/+$/, '');
      const url = `${base}/api/tools/request_rule`;

      const result = await postJson(url, body, {
        timeoutMs: 5000,
        headers: { 'x-code-auditor-client': 'cli' },
      });

      if (result.error) {
        console.error(chalk.red('Error:'), result.error);
        process.exit(1);
      }

      if (!result.ok) {
        const res = result.body as {
          error?: string;
          message?: string;
          fields?: Record<string, string[]>;
          retryAfterSeconds?: number;
        };
        if (res?.fields) {
          console.error(chalk.red(`Error: request rejected (${res.error ?? 'validation failed'})`));
          for (const [field, msgs] of Object.entries(res.fields)) {
            console.error(chalk.gray(`  ${field}: ${msgs.join('; ')}`));
          }
        } else if (res?.retryAfterSeconds !== undefined) {
          console.error(chalk.red(`Error: rate limited — retry in ${res.retryAfterSeconds}s`));
        } else {
          console.error(chalk.red(`Error: ${res?.message ?? res?.error ?? `HTTP ${result.status}`}`));
        }
        process.exit(1);
      }

      const out = result.body as {
        id: string;
        duplicateSubmission: boolean;
        existingRuleMatches: string[];
      };
      if (options.json) {
        process.stdout.write(JSON.stringify(out, null, 2) + '\n');
      } else {
        console.log(chalk.green(`✓ Rule request submitted${out.duplicateSubmission ? ' (duplicate — already received)' : ''}`));
        console.log(chalk.gray(`  receipt id: ${out.id}`));
        const matches = out.existingRuleMatches ?? [];
        console.log(chalk.gray(`  existingRuleMatches: ${matches.length ? matches.join(', ') : '(none)'}`));
      }
    } catch (error) {
      console.error(chalk.red('Error:'), error);
      process.exit(1);
    }
  });

// Generate configuration command
program
  .command('generate-config')
  .alias('gen')
  .description('Generate a .codeauditor.json scaffold with invariant rules')
  .option('-o, --output <dir>', 'Output directory', '.')
  .option('-i, --interactive', 'Interactive rule builder')
  .option('--overwrite', 'Overwrite an existing .codeauditor.json without confirmation')
  .option('-f, --force', 'Alias for --overwrite')
  .option('-y, --yes', 'Alias for --overwrite')
  .action(async (options) => {
    console.log(chalk.blue('🛠️  Code Auditor Config Generator'));
    console.log(chalk.gray('════════════════════════════════════════════════════'));
    
    try {
      await generateConfigurations(options);
    } catch (error) {
      console.error(chalk.red('Error:'), error);
      process.exit(1);
    }
  });

// Index command
const indexCmd = program
  .command('index')
  .description('Manage the code index')
  .action(() => {
    console.log(chalk.yellow('Use an index subcommand:'));
    console.log(chalk.gray('  code-audit index sync --path .     Sync the index from source files'));
    console.log(chalk.gray('  code-audit index cleanup            Remove stale entries for deleted files'));
    console.log(chalk.gray('  code-audit index reset              Clear all analysis data'));
  });

indexCmd
  .command('sync')
  .description('Synchronize index from source files')
  .option('--path <path>', 'Path to a specific file or directory', process.cwd())
  .option('--json', OPTION_OUTPUT_AS_JSON)
  .action(async (options) => {
    try {
      await initParsers();
      const targetPath = resolve(options.path || process.cwd());
      const isSingleFile = (await fs.stat(targetPath).catch(() => null))?.isFile();
      const projectRoot = isSingleFile ? dirname(targetPath) : targetPath;
      const db = CodeIndexDB.getInstance(undefined, projectRoot);
      await db.initialize();
      let result: any;

      if (isSingleFile) {
        result = await db.synchronizeFile(targetPath);
        result = { mode: 'sync', success: true, path: targetPath, ...(result || { message: 'File not found' }) };
      } else {
        const syncResult = await db.deepSync(targetPath);
        result = {
          mode: 'sync',
          success: true,
          syncedFiles: syncResult.syncedFiles,
          addedFunctions: syncResult.addedFunctions,
          updatedFunctions: syncResult.updatedFunctions,
          removedFunctions: syncResult.removedFunctions,
          errors: syncResult.errors,
          message: `Synced ${syncResult.syncedFiles} files: ${syncResult.addedFunctions} added, ${syncResult.updatedFunctions} updated, ${syncResult.removedFunctions} removed`,
        };
      }

      if (options.json) {
        process.stdout.write(JSON.stringify(result, null, 2) + '\n');
      } else {
        console.log(chalk.green(result.success ? '✓ Index sync complete' : '✗ Index sync failed'));
        if (result.message) console.log(chalk.gray(result.message));
      }
    } catch (error) {
      console.error(chalk.red('Error:'), error);
      process.exit(1);
    }
  });

/** Register a simple `index` subcommand that runs one mutation on the
 *  initialized index and prints the outcome (JSON or console). `cleanup` and
 *  `reset` share the get-instance/initialize/json-vs-console/try-catch
 *  scaffolding; only the mutation and its result prose differ, so they live
 *  here once and each command is a thin `defineIndexMutationCommand(...)` call. */
function defineIndexMutationCommand(
  name: string,
  description: string,
  work: (db: CodeIndexDB) => Promise<{ extra: Record<string, unknown>; greenLine: string; grayLine: string }>,
): void {
  indexCmd
    .command(name)
    .description(description)
    .option('--json', OPTION_OUTPUT_AS_JSON)
    .action(async (options: { json?: boolean }) => {
      try {
        const db = CodeIndexDB.getInstance();
        await db.initialize();
        const { extra, greenLine, grayLine } = await work(db);
        if (options.json) {
          process.stdout.write(JSON.stringify({ mode: name, success: true, ...extra }) + '\n');
        } else {
          console.log(chalk.green(greenLine));
          console.log(chalk.gray(grayLine));
        }
      } catch (error) {
        console.error(chalk.red('Error:'), error);
        process.exit(1);
      }
    });
}

defineIndexMutationCommand('cleanup', 'Remove index entries for deleted files', async (db) => {
  const result = await db.bulkCleanup();
  return {
    extra: result,
    greenLine: '✓ Cleanup complete',
    grayLine: `Removed ${result.removedCount} entries from ${result.removedFiles.length} deleted files`,
  };
});

defineIndexMutationCommand('reset', 'Clear all analysis data (preserves tasks and config)', async (db) => {
  await db.clearIndex();
  return {
    extra: { message: 'All analysis data cleared' },
    greenLine: '✓ Index reset complete',
    grayLine: 'All analysis-derived data cleared (tasks and config preserved)',
  };
});

// ── Index status command (Spec 14 R1) ──────────────────────────
indexCmd
  .command('status')
  .description('Show index health and graph statistics')
  .option('--json', OPTION_OUTPUT_AS_JSON)
  .action(async (options) => {
    try {
      const db = CodeIndexDB.getInstance();
      await db.initialize();
      const stats = await db.functionIndex.getStats();

      // Graph stats — non-fatal if graph cache is empty
      let graphStats: import('./types.js').GraphStats | null = null;
      try {
        graphStats = db.graph.getGraphStats();
      } catch {
        // No graph data yet — ok
      }

      if (options.json) {
        process.stdout.write(JSON.stringify({
          totalFunctions: stats.totalFunctions,
          totalFiles: stats.filesIndexed,
          languageBreakdown: stats.languages,
          graphStats: graphStats ? {
            callNodes: graphStats.callNodes,
            callEdges: graphStats.callEdges,
            unresolvedCalls: graphStats.unresolvedCalls,
            unresolvedShare: graphStats.unresolvedShare,
            importNodes: graphStats.importNodes,
            importEdges: graphStats.importEdges,
          } : null,
        }, null, 2) + '\n');
      } else {
        console.log(chalk.blue('📊 Index Status'));
        console.log(chalk.gray('══════════════════════════════════'));
        console.log(`${chalk.bold('Total functions:')} ${(stats.totalFunctions ?? 0).toLocaleString()}`);
        console.log(`${chalk.bold('Total files:')} ${(stats.filesIndexed ?? 0).toLocaleString()}`);
        if (stats.languages && Object.keys(stats.languages).length > 0) {
          console.log(chalk.bold('\nLanguage breakdown:'));
          for (const [lang, count] of Object.entries(stats.languages)) {
            console.log(`  ${lang}: ${(count as number).toLocaleString()}`);
          }
        }

        if (graphStats) {
          console.log(chalk.bold('\nCall Graph:'));
          console.log(`  ${chalk.bold('Nodes:')} ${graphStats.callNodes.toLocaleString()}`);
          console.log(`  ${chalk.bold('Edges:')} ${graphStats.callEdges.toLocaleString()}`);
          const pct = (graphStats.unresolvedShare * 100).toFixed(1);
          if (graphStats.unresolvedShare > 0.3) {
            console.log(`  ${chalk.yellow(`⚠ Unresolved: ${graphStats.unresolvedCalls.toLocaleString()} (${pct}%) — graph metrics may be incomplete`)}`);
          } else {
            console.log(`  ${chalk.bold('Unresolved:')} ${graphStats.unresolvedCalls.toLocaleString()} (${pct}%)`);
          }
          console.log(chalk.bold('\nImport Graph:'));
          console.log(`  ${chalk.bold('Nodes:')} ${graphStats.importNodes.toLocaleString()}`);
          console.log(`  ${chalk.bold('Edges:')} ${graphStats.importEdges.toLocaleString()}`);
        } else {
          console.log(chalk.gray('\nNo graph data available. Run a full sync (code-audit index sync) first.'));
        }
      }
    } catch (error) {
      console.error(chalk.red('Error:'), error);
      process.exit(1);
    }
  });

// Config command
const configCmd = program
  .command('config')
  .description('Manage analyzer configuration and invariant rules')
  .action(() => {
    console.log(chalk.yellow('Use a config subcommand:'));
    console.log(chalk.gray('  code-audit config rules-list       List invariant rules from .codeauditor.json'));
    console.log(chalk.gray('  code-audit config rules-check      Validate .codeauditor.json rules'));
    console.log(chalk.gray('  code-audit config profiles         Show active path profiles'));
    console.log(chalk.gray('  code-audit config detection        Show DB/validator provenance and inferred receivers'));
  });

configCmd
  .command('rules-list')
  .description('List all configured invariant rules from .codeauditor.json')
  .option('--config-path <path>', 'Path to .codeauditor.json')
  .option('--json', OPTION_OUTPUT_AS_JSON)
  .action(async (options) => {
    try {
      const pathModule = await import('path');
      const { readFileSync } = await import('fs');
      const configPath = options.configPath ||
        pathModule.join(process.cwd(), '.codeauditor.json');
      try {
        const raw = readFileSync(configPath, 'utf-8');
        const config = JSON.parse(raw);
        // `rules` is an array by schema; tolerate the `{}` shorthand some fixtures
        // and hand-edited configs use for "no rules" — `.map` on `{}` would throw.
        const rules = Array.isArray(config?.rules) ? config.rules : [];
        if (options.json) {
          process.stdout.write(JSON.stringify({
            rules: rules.map((r: any) => ({ id: r.id, kind: r.kind, severity: r.severity, message: r.message || null })),
            count: rules.length,
            configPath,
          }, null, 2) + '\n');
        } else {
          if (rules.length === 0) {
            console.log(chalk.yellow(`No rules found in ${configPath}`));
          } else {
            console.log(chalk.blue(`\n${rules.length} rule(s) in ${configPath}`));
            console.log(chalk.gray('──────────────────────────────────────────'));
            for (const r of rules) {
              const sevIcon = r.severity === 'critical' ? '🔴' : r.severity === 'severe' ? '🟠' : '🟡';
              console.log(`${sevIcon} ${chalk.bold(r.id)}  [${r.kind}] ${chalk.dim(r.severity)}`);
              if (r.message) console.log(`   ${r.message}`);
            }
          }
        }
      } catch (err: any) {
        console.error(chalk.red(`Failed to read rules: ${err.message}`));
        process.exit(1);
      }
    } catch (error) {
      console.error(chalk.red('Error:'), error);
      process.exit(1);
    }
  });

configCmd
  .command('rules-check')
  .description('Validate the current .codeauditor.json rules')
  .option('--config-path <path>', 'Path to .codeauditor.json')
  .option('--json', OPTION_OUTPUT_AS_JSON)
  .action(async (options) => {
    try {
      const pathModule = await import('path');
      const { readFileSync } = await import('fs');
      const { validateRulesConfig } = await import('./invariants/ruleValidator.js');
      const configPath = options.configPath ||
        pathModule.join(process.cwd(), '.codeauditor.json');
      try {
        const raw = readFileSync(configPath, 'utf-8');
        const config = JSON.parse(raw);
        const rulesArray = config?.rules;
        const errors = validateRulesConfig({ rules: rulesArray ?? [] });
        if (options.json) {
          process.stdout.write(JSON.stringify({
            valid: errors.length === 0,
            errors: errors.map(e => ({ ruleId: e.ruleId || null, message: e.message })),
            configPath,
          }, null, 2) + '\n');
        } else {
          if (errors.length === 0) {
            console.log(chalk.green(`✓ All rules valid (${configPath})`));
          } else {
            console.log(chalk.red(`✗ ${errors.length} validation error(s) in ${configPath}`));
            console.log(chalk.gray('──────────────────────────────────────────'));
            for (const e of errors) {
              const id = e.ruleId ? chalk.bold(e.ruleId) + ': ' : '';
              console.log(`  ${id}${chalk.red(e.message)}`);
            }
          }
        }
      } catch (err: any) {
        console.error(chalk.red(`Failed to read/parse config: ${err.message}`));
        process.exit(1);
      }
    } catch (error) {
      console.error(chalk.red('Error:'), error);
      process.exit(1);
    }
  });

// Config profiles subcommand — debug surface for path profiles (Spec-20 R5)
configCmd
  .command('profiles')
  .description('Show active path profiles and resolve per-file matching')
  .option('-p, --path <path>', OPTION_PROJECT_PATH, process.cwd())
  .option('--file <file>', 'Resolve profiles for a specific file')
  .option('--json', OPTION_OUTPUT_AS_JSON)
  .action(async (options) => {
    try {
      const pathModule = await import('path');
      const { resolveProjectConfig } = await import('./config/configLoader.js');
      const { resolvePathProfile } = await import('./config/pathProfiles.js');

      const projectRoot = pathModule.resolve(options.path);

      // Same resolver as the audit: config file over defaults, or defaults alone.
      const { config } = await resolveProjectConfig(projectRoot);
      const profiles: { name: string; paths: string[]; overrides: Record<string, unknown> }[] =
        (config.pathProfiles || []) as any;

      if (options.file) {
        // Resolve profiles for a specific file
        const filePath = pathModule.resolve(options.file);
        const resolved = resolvePathProfile(filePath, projectRoot, profiles);

        if (options.json) {
          process.stdout.write(JSON.stringify({
            file: options.file,
            resolvedFilePath: filePath,
            matchedProfileNames: resolved.matchedProfileNames,
            excludeFromGate: resolved.excludeFromGate || null,
            overrides: resolved.overrides,
          }, null, 2) + '\n');
        } else {
          if (resolved.matchedProfileNames.length === 0) {
            console.log(chalk.gray(`No profiles match: ${options.file}`));
          } else {
            console.log(chalk.bold(`Profiles matching: ${options.file}`));
            for (const name of resolved.matchedProfileNames) {
              console.log(`  ${chalk.cyan(name)}`);
            }
            if (resolved.excludeFromGate) {
              console.log(chalk.yellow(`  excludeFromGate: true`));
            }
            if (Object.keys(resolved.overrides).length > 0) {
              console.log(chalk.gray('  merged overrides:'));
              for (const [key, value] of Object.entries(resolved.overrides)) {
                console.log(chalk.gray(`    ${key}: ${JSON.stringify(value)}`));
              }
            }
          }
        }
      } else {
        // List all active profiles
        if (options.json) {
          process.stdout.write(JSON.stringify({
            projectRoot,
            profiles: profiles.map(p => ({
              name: p.name,
              paths: p.paths,
              overrides: p.overrides,
            })),
          }, null, 2) + '\n');
        } else {
          if (profiles.length === 0) {
            console.log(chalk.gray('No path profiles active.'));
          } else {
            console.log(chalk.bold('Active path profiles:'));
            for (const p of profiles) {
              console.log(`  ${chalk.cyan(p.name)}`);
              console.log(chalk.gray(`    paths: ${p.paths.join(', ')}`));
              if (p.overrides && Object.keys(p.overrides).length > 0) {
                for (const [key, value] of Object.entries(p.overrides)) {
                  console.log(chalk.gray(`    ${key}: ${JSON.stringify(value)}`));
                }
              }
            }
          }
        }
      }
    } catch (error) {
      console.error(chalk.red('Error:'), error);
      process.exit(1);
    }
  });

// Config detection subcommand — provenance debug surface (Spec-21 R2)
configCmd
  .command('detection')
  .description('Show DB-provenanced and inferred receiver identifiers with per-entry evidence')
  .option('-p, --path <path>', OPTION_PROJECT_PATH, process.cwd())
  .option('--json', OPTION_OUTPUT_AS_JSON)
  .option('--mode <mode>', 'Detection mode filter (hybrid, provenance, names)')
  .action(async (options) => {
    try {
      const pathModule = await import('path');
      const fsPromises = await import('fs/promises');
      const { initParsers } = await import('./languages/tree-sitter/parser.js');
      const { initializeLanguages } = await import('./languages/index.js');
      const { LanguageRegistry } = await import('./languages/LanguageRegistry.js');
      const { resolveProjectConfig } = await import('./config/configLoader.js');
      const provenanceMod = await import('./languages/provenance/provenance.js');
      const {
        buildProvenanceContext,
        inferReceivers,
      } = provenanceMod;

      initializeLanguages();
      await initParsers();
      const registry = LanguageRegistry.getInstance();
      const projectRoot = pathModule.resolve(options.path);

      // Load config to get detection mode and analyzer settings
      const config: any = (await resolveProjectConfig(projectRoot)).config;

      const detectionMode = options.mode ||
        config?.analyzerOptions?.schema?.detection?.mode ||
        config?.analyzerOptions?.['data-access']?.detection?.mode ||
        'hybrid';

      // Gather files
      const { findFiles } = await import('./utils/fileDiscovery.js');
      const files = await findFiles(projectRoot);

      const provenanced: Array<{
        identifier: string;
        file: string;
        reason: string;
        source: string;
        chain?: string[];
      }> = [];

      const validatorIdentifiers: Array<{
        identifier: string;
        file: string;
        reason: string;
        source: string;
        chain?: string[];
      }> = [];

      const inferred: Array<{
        identifier: string;
        file: string;
        reason: string;
      }> = [];

      // Per-file scan
      for (const filePath of files.slice(0, 500)) {
        const relPath = pathModule.relative(projectRoot, filePath);
        const adapter = registry.getAdapterForFile(filePath);
        if (!adapter) continue;

        try {
          const sourceCode = await fsPromises.readFile(filePath, 'utf-8');
          const ast = await adapter.parse(filePath, sourceCode);
          if (!ast?.root) continue;

          const schemaCfg = config?.analyzerOptions?.schema ?? {};
          const daCfg = config?.analyzerOptions?.['data-access'] ?? {};

          // Build provenance context using schema analyzer config (most complete)
          const ctx = buildProvenanceContext(ast, adapter, sourceCode, {
            mode: detectionMode as any,
            dbBindingNames: schemaCfg.dbBindingNames ?? daCfg.dbBindingNames,
          });

          // Collect DB-provenanced
          for (const [id, evidence] of ctx.dbProvenanced) {
            provenanced.push({
              identifier: id,
              file: relPath,
              reason: evidence.reason,
              source: evidence.source,
              chain: evidence.chain.length > 0 ? evidence.chain : undefined,
            });
          }

          // Collect validator-provenanced
          for (const [id, evidence] of ctx.validatorProvenanced) {
            validatorIdentifiers.push({
              identifier: id,
              file: relPath,
              reason: evidence.reason,
              source: evidence.source,
              chain: evidence.chain.length > 0 ? evidence.chain : undefined,
            });
          }

          // Run inference
          if (ctx.dbProvenanced.size > 0) {
            const inf = inferReceivers(ctx.dbProvenanced, ast, adapter, sourceCode);
            for (const ev of inf.evidence) {
              inferred.push({
                identifier: ev.identifier,
                file: relPath,
                reason: ev.reason,
              });
            }
          }
        } catch {
          // Skip unparseable files
        }
      }

      // Persist provenance to code index for cross-file consumption (Spec-21 R2)
      try {
        const db = CodeIndexDB.getInstance();
        await db.initialize();

        // Store per-file provenance
        const byFile = new Map<string, { dbProvenanced: typeof provenanced; validatorProvenanced: typeof validatorIdentifiers }>();
        for (const p of provenanced) {
          const entry = byFile.get(p.file) || (byFile.set(p.file, { dbProvenanced: [], validatorProvenanced: [] }), byFile.get(p.file)!);
          entry.dbProvenanced.push(p);
        }
        for (const v of validatorIdentifiers) {
          const entry = byFile.get(v.file) || (byFile.set(v.file, { dbProvenanced: [], validatorProvenanced: [] }), byFile.get(v.file)!);
          entry.validatorProvenanced.push(v);
        }
        for (const [file, data] of byFile) {
          db.provenance.storeFileProvenance(file, data);
        }

        // Store inferred receivers
        db.inferredReceivers.storeInferredReceivers(inferred);
      } catch {
        // Index not available — skip persistence
      }

      printDetectionResults({
        json: options.json,
        mode: detectionMode,
        projectRoot,
        filesScanned: files.slice(0, 500).length,
        dbProvenanced: provenanced,
        validatorProvenanced: validatorIdentifiers,
        inferred,
      });
    } catch (error) {
      console.error(chalk.red('Error:'), error);
      process.exit(1);
    }
  });

// Renders the `config detection` results — pulled out of the `.action` handler so
// the scan/persist logic stays short and the two output shapes (JSON vs human) are
// isolated from the provenance collection.
function printDetectionResults(params: {
  json: boolean;
  mode: string;
  projectRoot: string;
  filesScanned: number;
  dbProvenanced: Array<{ identifier: string; file: string; reason: string; source: string; chain?: string[] }>;
  validatorProvenanced: Array<{ identifier: string; file: string; reason: string; source: string; chain?: string[] }>;
  inferred: Array<{ identifier: string; file: string; reason: string }>;
}): void {
  const { json, mode, projectRoot, filesScanned, dbProvenanced, validatorProvenanced, inferred } = params;

  if (json) {
    process.stdout.write(JSON.stringify({
      mode,
      projectRoot,
      filesScanned,
      dbProvenanced,
      validatorProvenanced,
      inferred,
    }, null, 2) + '\n');
    return;
  }

  console.log(chalk.bold(`Detection mode: ${chalk.cyan(mode)}`));
  console.log(chalk.gray(`Scanned ${filesScanned} files`));
  console.log();

  if (dbProvenanced.length > 0) {
    console.log(chalk.bold('DB-Provenanced Identifiers:'));
    for (const p of dbProvenanced) {
      const reasonColor = p.reason === 'fallback'
        ? chalk.yellow
        : p.reason === 'package'
          ? chalk.green
          : chalk.cyan;
      console.log(`  ${chalk.white(p.identifier)} ${chalk.gray(`(${p.file})`)}`);
      console.log(`    ${reasonColor(`reason: ${p.reason}`)} — ${chalk.gray(p.source)}`);
      if (p.chain) {
        console.log(`    ${chalk.gray(`chain: ${p.chain.join(' → ')}`)}`);
      }
    }
    console.log();
  }

  if (inferred.length > 0) {
    console.log(chalk.bold('Inferred Receivers:'));
    for (const i of inferred) {
      console.log(`  ${chalk.white(i.identifier)} ${chalk.gray(`(${i.file})`)}`);
      console.log(`    ${chalk.magenta(i.reason)}`);
    }
    console.log();
  }

  if (validatorProvenanced.length > 0) {
    console.log(chalk.bold('Validator-Provenanced Identifiers:'));
    for (const v of validatorProvenanced) {
      console.log(`  ${chalk.white(v.identifier)} ${chalk.gray(`(${v.file})`)}`);
      console.log(`    ${chalk.green(`reason: ${v.reason}`)} — ${chalk.gray(v.source)}`);
    }
    console.log();
  }

  if (dbProvenanced.length === 0 && inferred.length === 0 && validatorProvenanced.length === 0) {
    console.log(chalk.gray('No DB-provenanced, inferred, or validator-provenanced identifiers found.'));
  }
}

// Search command
program
  .command('search <query>')
  .description('Search the code index with operator syntax: calls:<fn>, dep:<module>, lang:<lang>, complexity:>N, etc.')
  .option('-l, --limit <limit>', 'Result limit', '20')
  .option('--language <lang>', 'Filter by language (typescript, javascript, go, lua)')
  .option('--json', 'Output results as JSON')
  .option('--definition', 'Look up a specific symbol definition by name')
  .option('-p, --path <path>', 'Project whose index to search (default: the project containing the cwd)', process.cwd())
  .action(async (query, options) => {
    try {
      await initParsers();
      await runSearch(query, options);
    } catch (error) {
      console.error(chalk.red('Error:'), error);
      process.exit(1);
    }
  });

// Code map command
program
  .command('map')
  .alias('codemap')
  .description('Generate a human-readable map of the codebase')
  .option('-p, --path <path>', 'Project path to map', process.cwd())
  .option('--no-complexity', 'Exclude complexity metrics')
  .option('--no-documentation', 'Exclude documentation analysis') 
  .option('--no-dependencies', 'Exclude dependency information')
  .option('--include-usage', 'Include function usage and call information')
  .option('--no-group-by-directory', 'Don\'t group files by directory')
  .option('--max-depth <depth>', 'Maximum files to show per directory', '10')
  .option('--no-unused-imports', 'Hide unused import warnings')
  .option('--min-complexity <threshold>', 'Minimum complexity threshold for warnings', '7')
  .option('-o, --output <file>', 'Save output to file instead of displaying')
  .option('--overwrite', 'Overwrite an existing output file (default: refuse)')
  .action(async (options) => {
    console.log(chalk.blue('🗺️  Codebase Map Generator'));
    console.log(chalk.gray('════════════════════════════════════════════════════'));
    
    try {
      await generateCodeMap(options);
    } catch (error) {
      console.error(chalk.red('Error:'), error);
      process.exit(1);
    }
  });

// Tasks command — thin adapter over MCP service layer
const tasksCmd = program
  .command('tasks')
  .description('Manage the per-project task queue')
  .action(() => {
    console.log(chalk.yellow('Use a tasks subcommand: list, create, get, update, complete, delete, from-audit'));
    console.log(chalk.gray('  code-audit tasks list              List all tasks'));
    console.log(chalk.gray('  code-audit tasks create --title "Fix SQL injection"'));
    console.log(chalk.gray('  code-audit tasks get <taskId>      Get task details'));
    console.log(chalk.gray('  code-audit tasks update <taskId> --status in_progress'));
    console.log(chalk.gray('  code-audit tasks complete <taskId>  Mark task done'));
    console.log(chalk.gray('  code-audit tasks delete <taskId>    Delete a task'));
    console.log(chalk.gray('  code-audit tasks from-audit         Create tasks from audit violations'));
  });

tasksCmd
  .command('list')
  .description('List project tasks')
  .option('--status <status>', 'Filter by status (open, in_progress, completed)')
  .option('--source <source>', 'Filter by source (manual, audit)')
  .option('--priority <priority>', 'Filter by priority (low, medium, high)')
  .option('--label <label>', 'Filter by label')
  .option('--limit <limit>', 'Result limit', '50')
  .option('--json', OPTION_OUTPUT_AS_JSON)
  .action(async (options) => {
    try {
      const args: Record<string, unknown> = { action: 'list' };
      if (options.status) args.status = options.status;
      if (options.source) args.source = options.source;
      if (options.priority) args.priority = options.priority;
      if (options.label) args.label = options.label;
      if (options.limit) args.limit = parseInt(options.limit, 10);

      const { handleProjectTasks } = await import('./mcp-tools/projectTasks.js');
      const result = await handleProjectTasks(args);

      if (options.json) {
        process.stdout.write(JSON.stringify(result, null, 2) + '\n');
      } else if (result.success) {
        const tasks = (result as any).tasks || [];
        if (tasks.length === 0) {
          console.log(chalk.yellow('No tasks found.'));
        } else {
          for (const t of tasks) {
            const icon = t.status === 'completed' ? '✅' : t.status === 'in_progress' ? '🔄' : '📋';
            const priority = t.priority ? chalk.dim(` [${t.priority}]`) : '';
            console.log(`${icon} ${chalk.bold(t.title ?? t.id)}${priority}`);
            if (t.description) console.log(chalk.dim(`   ${t.description}`));
          }
        }
      } else {
        console.error(chalk.red(result.error || UNKNOWN_ERROR));
        process.exit(1);
      }
    } catch (error) {
      console.error(chalk.red('Error:'), error);
      process.exit(1);
    }
  });

tasksCmd
  .command('create')
  .description('Create a project task')
  .requiredOption('--title <title>', 'Task title')
  .option('--description <description>', 'Task description')
  .option('--priority <priority>', 'Priority (low, medium, high)')
  .option('--status <status>', 'Status (open, in_progress)')
  .option('--labels <labels>', 'Comma-separated labels')
  .option('--json', OPTION_OUTPUT_AS_JSON)
  .action(async (options) => {
    try {
      const args: Record<string, unknown> = {
        action: 'create',
        title: options.title,
      };
      if (options.description) args.description = options.description;
      if (options.priority) args.priority = options.priority;
      if (options.status) args.status = options.status;
      if (options.labels) args.labels = options.labels.split(',').map((s: string) => s.trim());

      const { handleProjectTasks } = await import('./mcp-tools/projectTasks.js');
      const result = await handleProjectTasks(args);

      if (options.json) {
        process.stdout.write(JSON.stringify(result, null, 2) + '\n');
      } else if (result.success) {
        const task = (result as any).task || {};
        console.log(chalk.green(`✓ Task created: ${task.title || task.taskId || 'unknown'}`));
      } else {
        console.error(chalk.red(result.error || UNKNOWN_ERROR));
        process.exit(1);
      }
    } catch (error) {
      console.error(chalk.red('Error:'), error);
      process.exit(1);
    }
  });

tasksCmd
  .command('get <taskId>')
  .description('Get a task by ID')
  .option('--json', OPTION_OUTPUT_AS_JSON)
  .action(async (taskId, options) => {
    try {
      const { handleProjectTasks } = await import('./mcp-tools/projectTasks.js');
      const result = await handleProjectTasks({ action: 'get', taskId });

      if (options.json) {
        process.stdout.write(JSON.stringify(result, null, 2) + '\n');
      } else if (result.success) {
        const t = (result as any).task;
        console.log(chalk.blue(`\nTask: ${t.title}`));
        console.log(chalk.gray('──────────────────────────────────────────'));
        console.log(`${chalk.bold('ID:')} ${t.id}`);
        console.log(`${chalk.bold('Status:')} ${t.status}`);
        if (t.priority) console.log(`${chalk.bold('Priority:')} ${t.priority}`);
        if (t.description) console.log(`${chalk.bold('Description:')}\n${t.description}`);
        if (t.labels?.length) console.log(`${chalk.bold('Labels:')} ${t.labels.join(', ')}`);
        if (t.relatedFiles?.length) console.log(`${chalk.bold('Files:')} ${t.relatedFiles.join(', ')}`);
        if (t.fingerprint) console.log(chalk.dim(`\nfingerprint: ${t.fingerprint}`));
      } else {
        console.error(chalk.red(result.error || UNKNOWN_ERROR));
        process.exit(1);
      }
    } catch (error) {
      console.error(chalk.red('Error:'), error);
      process.exit(1);
    }
  });

tasksCmd
  .command('update <taskId>')
  .description('Update a task')
  .option('--title <title>', 'New title')
  .option('--description <description>', 'New description')
  .option('--status <status>', 'New status (open, in_progress, completed)')
  .option('--priority <priority>', 'New priority (low, medium, high)')
  .option('--labels <labels>', 'Comma-separated labels')
  .option('--json', OPTION_OUTPUT_AS_JSON)
  .action(async (taskId, options) => {
    try {
      const patch: Record<string, unknown> = {};
      if (options.title) patch.title = options.title;
      if (options.description) patch.description = options.description;
      if (options.status) patch.status = options.status;
      if (options.priority) patch.priority = options.priority;
      if (options.labels) patch.labels = options.labels.split(',').map((s: string) => s.trim());

      if (Object.keys(patch).length === 0) {
        console.error(chalk.yellow('No update fields provided. Use --title, --description, --status, --priority, or --labels.'));
        process.exit(1);
      }

      const { handleProjectTasks } = await import('./mcp-tools/projectTasks.js');
      const result = await handleProjectTasks({ action: 'update', taskId, patch });

      if (options.json) {
        process.stdout.write(JSON.stringify(result, null, 2) + '\n');
      } else if (result.success) {
        console.log(chalk.green(`✓ Task updated`));
      } else {
        console.error(chalk.red(result.error || UNKNOWN_ERROR));
        process.exit(1);
      }
    } catch (error) {
      console.error(chalk.red('Error:'), error);
      process.exit(1);
    }
  });

/** Run a single-taskId tasks subcommand and print its result. */
function makeTaskIdAction(action: string, successLabel: string) {
  return async (taskId: string, options: { json?: boolean }) => {
    try {
      const { handleProjectTasks } = await import('./mcp-tools/projectTasks.js');
      const result = await handleProjectTasks({ action, taskId });

      if (options.json) {
        process.stdout.write(JSON.stringify(result, null, 2) + '\n');
      } else if (result.success) {
        console.log(chalk.green(`✓ ${successLabel}`));
      } else {
        console.error(chalk.red(result.error || UNKNOWN_ERROR));
        process.exit(1);
      }
    } catch (error) {
      console.error(chalk.red('Error:'), error);
      process.exit(1);
    }
  };
}

tasksCmd
  .command('complete <taskId>')
  .description('Mark a task as completed')
  .option('--json', OPTION_OUTPUT_AS_JSON)
  .action(makeTaskIdAction('complete_task', 'Task completed'));

tasksCmd
  .command('delete <taskId>')
  .description('Delete a task')
  .option('--json', OPTION_OUTPUT_AS_JSON)
  .action(makeTaskIdAction('delete', 'Task deleted'));

tasksCmd
  .command('from-audit')
  .description('Populate tasks from audit violations')
  .option('--auditJobId <id>', 'Specific audit result ID')
  .option('--severities <severities>', 'Comma-separated severities (critical,severe,high)', 'critical,severe,high')
  .option('--json', OPTION_OUTPUT_AS_JSON)
  .action(async (options) => {
    try {
      const args: Record<string, unknown> = { action: 'from_audit' };
      if (options.auditJobId) args.auditJobId = options.auditJobId;
      if (options.severities) args.severities = options.severities.split(',').map((s: string) => s.trim());

      const { handleProjectTasks } = await import('./mcp-tools/projectTasks.js');
      const result = await handleProjectTasks(args);

      if (options.json) {
        process.stdout.write(JSON.stringify(result, null, 2) + '\n');
      } else if (result.success) {
        const r = result as any;
        console.log(chalk.green(`✓ Created ${r.created || 0} task(s), skipped ${r.skipped || 0} (duplicates)`));
        if (r.tasks?.length) {
          for (const t of r.tasks) {
            console.log(`  📋 ${chalk.bold(t.title)}`);
          }
        }
      } else if (result.error === 'No audit results found. Run an audit first, or provide an auditJobId.') {
        // Not a real error — just nothing to convert. Exit 0 so scripts don't break.
        console.log(chalk.yellow(result.error));
      } else {
        console.error(chalk.red(result.error || UNKNOWN_ERROR));
        process.exit(1);
      }
    } catch (error) {
      console.error(chalk.red('Error:'), error);
      process.exit(1);
    }
  });

// ── Ledger command — Spec 11 R1 ──────────────────────────────────────────
// ── Hotspots command (Spec 13 R2/R3) ─────────────────────────────────────────

program
  .command('hotspots')
  .description('Rank files and functions by hotspot score (churn × complexity)')
  .option('--limit <n>', 'Max entries to show')
  .option('--path <dir>', 'Target directory (triggers spot churn extraction if index is empty)')
  .option('--json', OPTION_OUTPUT_AS_JSON)
  .action(async (options) => {
    try {
      const db = CodeIndexDB.getInstance();
      await db.initialize();
      const rawDb = db.rawDb;

      // Trigger a fast churn extraction if no hotspot scores exist yet
      const existing = rawDb.prepare('SELECT COUNT(*) AS cnt FROM hotspot_scores').get() as any;
      if (existing.cnt === 0 && options.path) {
        const { extractChurn } = await import('./churn/churnExtractor.js');
        const { computeHotspots } = await import('./hotspots/hotspotScorer.js');
        const { resolveProjectConfig } = await import('./config/configLoader.js');
        const { DEFAULT_CHURN_CONFIG } = await import('./config/defaults.js');
        try {
          // Read the `churn` config key (Spec 13 R1) — the literal
          // `{ churnWindowMonths: 12 }` was the orphan; the window now resolves
          // from `.codeauditor.json` with DEFAULT_CHURN_CONFIG as the default.
          const { config } = await resolveProjectConfig(options.path);
          extractChurn(rawDb, options.path, config.churn ?? DEFAULT_CHURN_CONFIG);
          computeHotspots(rawDb);
        } catch (err) {
          // Graceful: no git repo or extraction failure.
          // Warn so the agent/user knows hotspots are unavailable.
          const message = err instanceof Error ? err.message : String(err);
          console.warn(`[code-audit] On-demand churn extraction failed: ${message}`);
        }
      }

      const rows = rawDb.prepare(`
        SELECT target, type, score, churn_pct, complexity_pct, commit_count,
               distinct_authors, dominant_author, dominant_author_share,
               bus_factor_risk, complexity
        FROM hotspot_scores
        ORDER BY score DESC
        ${options.limit ? 'LIMIT ?' : ''}
      `).all(...(options.limit ? [parseInt(options.limit, 10)] : [])) as any[];

      if (options.json) {
        const entries = rows.map((r: any) => ({
          target: r.target,
          type: r.type,
          score: Math.round(r.score * 1000) / 1000,
          churnPercentile: Math.round(r.churn_pct * 1000) / 1000,
          complexityPercentile: Math.round(r.complexity_pct * 1000) / 1000,
          commitCount: r.commit_count,
          distinctAuthors: r.distinct_authors,
          dominantAuthor: r.dominant_author,
          dominantAuthorShare: Math.round((r.dominant_author_share ?? 0) * 1000) / 1000,
          busFactorRisk: !!r.bus_factor_risk,
          complexity: r.complexity,
        }));
        process.stdout.write(JSON.stringify(entries, null, 2) + '\n');
      } else if (rows.length === 0) {
        console.log(chalk.gray('No hotspot data found. Run a full sync with --path in a git repo first.'));
      } else {
        console.log(chalk.blue(`Hotspots (${rows.length}):\n`));
        for (const r of rows) {
          const icon = r.bus_factor_risk ? chalk.red(' ⚠ BUS-FACTOR') : '';
          const typeColor = r.type === 'function' ? chalk.cyan : chalk.yellow;
          const scorePct = Math.round(r.score * 100);
          const bar = scorePct > 0 ? '█'.repeat(Math.max(1, Math.round(scorePct / 5))) : '';
          console.log(
            `  ${typeColor(`[${r.type}]`)} ${r.target}` +
            `\n    score: ${chalk.bold(`${scorePct}%`)} ${chalk.gray(bar)}` +
            `  churn: ${r.commit_count} commits (${r.distinct_authors} authors)` +
            `  complexity: ${r.complexity}` +
            `${r.dominant_author ? `  owner: ${r.dominant_author} (${Math.round(r.dominant_author_share * 100)}%)` : ''}` +
            `${icon}`,
          );
        }
      }
    } catch (error) {
      console.error(chalk.red('Error:'), error);
      process.exit(1);
    }
  });

// ── Risk command — Spec 14 R2 ───────────────────────────────────────
program
  .command('risk')
  .description('Rank functions by architectural risk (PageRank × betweenness × complexity × untested)')
  .option('--limit <n>', 'Max entries to show', '20')
  .option('--path <dir>', OPTION_PROJECT_PATH, process.cwd())
  .option('--json', OPTION_OUTPUT_AS_JSON)
  .option('--format <format>', 'Output format: dot (call-graph neighborhood of top functions)')
  .action(async (options) => {
    try {
      const db = CodeIndexDB.getInstance();
      await db.initialize();
      const rawDb = db.rawDb;

      const { computeRisk, buildCallGraphFromCache } = await import('./graph/callGraph.js');
      const { graph: callGraph } = buildCallGraphFromCache(rawDb);
      const riskEntries = computeRisk(
        rawDb,
        callGraph.adjacency,
        callGraph.nodeIds,
        callGraph.nodeNames,
        callGraph.nodePaths
      );
      const limit = parseInt(options.limit, 10) || 20;
      const top = riskEntries.slice(0, limit);

      if (options.format === 'dot') {
        // DOT output: call-graph neighborhood of top-N risk functions
        const { callGraphToDot } = await import('./graph/outputFormatter.js');

        // Collect IDs for top risk functions — one query for the whole top-N
        // set, not one query per function (loop-query).
        const topIds = new Set<number>();
        if (top.length > 0) {
          const orClause = top.map(() => '(name = ? AND file_path = ?)').join(' OR ');
          const params = top.flatMap((e) => [e.functionName, e.filePath]);
          const rows = rawDb.prepare(
            `SELECT id FROM functions WHERE ${orClause}`
          ).all(...params) as Array<{ id: number }>;
          for (const r of rows) topIds.add(r.id);
        }

        const dot = callGraphToDot(callGraph, {
          label: `Call Graph — Top ${top.length} Risk Functions`,
          maxNodes: 60,
          rankdir: 'LR',
          showWeights: true,
        });
        process.stdout.write(dot);
      } else if (options.json) {
        process.stdout.write(JSON.stringify(top.map(e => ({
          functionName: e.functionName,
          filePath: e.filePath,
          pageRankPercentile: Math.round(e.pageRankPercentile * 1000) / 1000,
          betweennessPercentile: Math.round(e.betweennessPercentile * 1000) / 1000,
          complexityPercentile: Math.round(e.complexityPercentile * 1000) / 1000,
          untested: e.untested,
          riskScore: Math.round(e.riskScore * 1000) / 1000,
        })), null, 2) + '\n');
      } else if (top.length === 0) {
        console.log(chalk.gray('No risk data available. Run a full sync (code-audit index sync) first.'));
      } else {
        console.log(chalk.blue(`Risk Rankings (${top.length} of ${riskEntries.length}):\n`));
        console.log(chalk.gray(
          'Rank  Function                            File                                PR%    BW%    CX%   Untested   Risk'
        ));
        console.log(chalk.gray(
          '────  ────────                            ────                                ───    ───    ───   ────────   ────'
        ));
        for (let i = 0; i < top.length; i++) {
          const e = top[i];
          const fnName = e.functionName.length > 36 ? e.functionName.slice(0, 33) + '...' : e.functionName.padEnd(36);
          const fp = (e.filePath || '').length > 36 ? '...' + (e.filePath || '').slice(-33) : (e.filePath || '').padEnd(36);
          const prPct = String(Math.round(e.pageRankPercentile * 100)).padStart(4);
          const bwPct = String(Math.round(e.betweennessPercentile * 100)).padStart(4);
          const cxPct = String(Math.round(e.complexityPercentile * 100)).padStart(4);
          const untested = e.untested ? chalk.red(' ✗      ') : chalk.green(' ✓      ');
          const riskScore = String((Math.round(e.riskScore * 1000) / 1000).toFixed(3)).padStart(6);
          console.log(
            `  ${chalk.dim(String(i + 1).padStart(3))}  ${chalk.bold(fnName)}  ${chalk.green(fp)}  ${prPct}  ${bwPct}  ${cxPct}  ${untested}  ${chalk.yellow(riskScore)}`
          );
        }
        console.log(chalk.gray('\nPR% = PageRank percentile, BW% = Betweenness percentile, CX% = Complexity percentile'));
        console.log(chalk.gray('Risk = max(PR%, BW%) × CX% × (1 + untested)'));
      }
    } catch (error) {
      console.error(chalk.red('Error:'), error);
      process.exit(1);
    }
  });

const ledgerCmd = program
  .command('ledger')
  .description('View and manage the findings ledger (append-only audit history)');

ledgerCmd
  .command('list')
  .description('List recent audit runs')
  .option('--limit <n>', 'Max runs to show', '20')
  .option('--json', OPTION_OUTPUT_AS_JSON)
  .action(async (options) => {
    try {
      const { listRuns } = await import('./ledger.js');
      const db = CodeIndexDB.getInstance();
      await db.initialize();
      const runs = listRuns(db.rawDb);
      const limit = parseInt(options.limit, 10) || 20;
      const limited = runs.slice(0, limit);

      if (options.json) {
        process.stdout.write(JSON.stringify(limited, null, 2) + '\n');
      } else if (limited.length === 0) {
        console.log(chalk.gray('No audit runs in the ledger yet. Run an audit first.'));
      } else {
        console.log(chalk.blue(`Ledger runs (${limited.length} of ${runs.length}):`));
        for (const r of limited) {
          const dirty = (r as any).gitDirty ? chalk.yellow(' [dirty]') : '';
          console.log(`  ${chalk.bold(r.runId.slice(0, 8))}  ${r.timestamp}  ${r.surface}/${r.scope}  ${r.findingCount} findings  ${r.durationMs}ms  exit=${r.exitStatus}${dirty}`);
        }
      }
    } catch (error) {
      console.error(chalk.red('Error:'), error);
      process.exit(1);
    }
  });

ledgerCmd
  .command('export')
  .description('Export ledger as JSON')
  .option('--since <iso>', 'Only runs from this ISO timestamp')
  .option('--json', 'Output as JSON (always on for export)')
  .action(async (options) => {
    try {
      const { exportLedger } = await import('./ledger.js');
      const db = CodeIndexDB.getInstance();
      await db.initialize();
      const data = exportLedger(db.rawDb, options.since);
      process.stdout.write(JSON.stringify(data, null, 2) + '\n');
    } catch (error) {
      console.error(chalk.red('Error:'), error);
      process.exit(1);
    }
  });

ledgerCmd
  .command('stats')
  .description('Show aggregated ledger statistics')
  .option('--json', OPTION_OUTPUT_AS_JSON)
  .action(async (options) => {
    try {
      const { getLedgerStats } = await import('./ledger.js');
      const db = CodeIndexDB.getInstance();
      await db.initialize();
      const stats = getLedgerStats(db.rawDb);

      if (options.json) {
        process.stdout.write(JSON.stringify(stats, null, 2) + '\n');
      } else {
        console.log(chalk.blue(`Total runs: ${stats.totalRuns}`));
        for (const [analyzer, a] of Object.entries(stats.perAnalyzer)) {
          console.log(chalk.bold(`\n${analyzer} (${a.total} findings):`));
          for (const [rule, count] of Object.entries(a.perRule)) {
            console.log(`  ${rule}: ${count}`);
          }
          const sev = a.severityDistribution;
          if (Object.keys(sev).length > 0) {
            console.log(`  severity: ${Object.entries(sev).map(([k, v]) => `${k}=${v}`).join(', ')}`);
          }
        }
      }
    } catch (error) {
      console.error(chalk.red('Error:'), error);
      process.exit(1);
    }
  });

ledgerCmd
  .command('trends')
  .description('Compare consecutive full-audit runs and report new vs fixed readings per rule')
  .option('--since <runId>', 'Only consider runs after this run ID')
  .option('--json', OPTION_OUTPUT_AS_JSON)
  .action(async (options) => {
    try {
      const { getTrends } = await import('./ledger.js');
      const db = CodeIndexDB.getInstance();
      await db.initialize();
      const trends = getTrends(db.rawDb, options.since);

      if (options.json) {
        process.stdout.write(JSON.stringify(trends, null, 2) + '\n');
      } else if (!trends) {
        console.log(chalk.gray('Need at least 2 full-audit runs of the same target for trend analysis.'));
      } else {
        console.log(chalk.blue(`Trends for ${chalk.bold(trends.target)}`));
        console.log(chalk.gray(`  ${trends.runPairs.length} run pairs from ${trends.timeRange.start} to ${trends.timeRange.end}\n`));

        // Sort rules by |net| descending
        const rules = Object.values(trends.perRule).sort((a, b) => Math.abs(b.net) - Math.abs(a.net));

        if (rules.length === 0) {
          console.log(chalk.gray('No trend changes detected — findings are stable across runs.'));
        } else {
          for (const r of rules) {
            const netIcon = r.net > 0 ? chalk.green(`↓${r.net}`) : r.net < 0 ? chalk.red(`↑${-r.net}`) : chalk.gray('→0');
            console.log(
              `  ${chalk.bold(r.rule)}` +
              `  new: ${chalk.red(r.newCount)}` +
              `  fixed: ${chalk.green(r.fixedCount)}` +
              `  net: ${netIcon}`,
            );
          }
        }

        // Comparison basis
        console.log(chalk.gray(`\nComparison basis: target=${trends.target}, ${trends.runPairs.length} consecutive full-audit pairs`));
        if (options.since) {
          console.log(chalk.gray(`Filter: since run ${options.since.slice(0, 8)}`));
        }
      }
    } catch (error) {
      console.error(chalk.red('Error:'), error);
      process.exit(1);
    }
  });

ledgerCmd
  .command('import')
  .description('Import D1 interim ledger files from a directory')
  .requiredOption('--dir <path>', 'Directory of JSON run files')
  .action(async (options) => {
    try {
      const { importLedgerFromDir } = await import('./ledger.js');
      const db = CodeIndexDB.getInstance();
      await db.initialize();
      const result = importLedgerFromDir(db.rawDb, options.dir);
      console.log(chalk.green(`✓ Imported ${result.imported} runs, skipped ${result.skipped}`));
    } catch (error) {
      console.error(chalk.red('Error:'), error);
      process.exit(1);
    }
  });

// ── Spec 41 — Detached runs & queryable findings (CLI) ──────────────────────
// `audit --detach` forks workers/auditJobRunner; `status`/`result`/`jobs` read
// the persisted ledger. One job model (the ledger run), one write path — these
// are thin wrappers over ledger.ts + mcpAuditJobs.ts, not a second store.

function spec41StatusBadge(status: string): string {
  switch (status) {
    case 'completed':
      return chalk.green('completed');
    case 'running':
      return chalk.cyan('running');
    case 'queued':
      return chalk.blue('queued');
    case 'failed':
      return chalk.red('failed');
    default:
      return status;
  }
}

function spec41SeverityColor(severity: string): (s: string) => string {
  if (severity === 'critical') return chalk.red;
  if (severity === 'severe') return chalk.yellow;
  return chalk.gray;
}

/**
 * Render a run's staleness: the cheap marker (changed count) plus, when stale,
 * the per-file diff. The cheap stat-only pass in `computeStaleness` populates
 * `changedFiles` on divergence, so this list is the full `--stale` deliverable
 * regardless of whether the caller requested `full`. Bounded so a mass-change
 * doesn't flood the terminal; the JSON path always carries the complete list.
 */
function spec41RenderStaleness(staleness: { stale: boolean; changedFiles: string[] } | null): void {
  if (!staleness) {
    console.log(chalk.gray('  stale:    n/a'));
    return;
  }
  if (!staleness.stale) {
    console.log(chalk.gray('  stale:    no (working tree unchanged)'));
    return;
  }
  console.log(chalk.yellow(`  stale:    ${staleness.changedFiles.length} file(s) changed since run`));
  const maxFiles = 20;
  for (const f of staleness.changedFiles.slice(0, maxFiles)) {
    console.log(chalk.yellow(`            + ${f}`));
  }
  if (staleness.changedFiles.length > maxFiles) {
    console.log(chalk.gray(`            … and ${staleness.changedFiles.length - maxFiles} more`));
  }
}

/**
 * Spec 41 — `audit --detach`. Persists a `queued` run, opens a per-run log as
 * the child's stderr, and forks workers/auditJobRunner detached. Returns with
 * the job id; the parent never parses or hashes, so it stays sub-second even
 * on a minutes-long corpus.
 */
async function runDetachedAudit(options: {
  path?: string;
}): Promise<void> {
  const { openSync } = await import('node:fs');
  const { createAuditJob } = await import('./services/auditJobService.js');
  const { patchLedgerRun } = await import('./ledger.js');
  const { assertAuditPathExists } = await import('./mcpToolErrors.js');
  const { getPersistedStorageRoot } = await import('./dataPaths.js');

  const auditPath = resolve(options.path || process.cwd());
  const { isFile } = await assertAuditPathExists(auditPath);
  const projectRoot = isFile ? dirname(auditPath) : auditPath;

  const db = CodeIndexDB.getInstance(undefined, projectRoot);
  await db.initialize();

  const job = createAuditJob(db.rawDb, projectRoot, { surface: 'cli', command: 'audit --detach' });

  // The log is the diagnosable trace when the child dies before its first DB
  // patch (e.g. inside initParsers()). Lives next to the index db.
  const logsDir = join(getPersistedStorageRoot(projectRoot), 'logs');
  await fs.mkdir(logsDir, { recursive: true });
  const logPath = join(logsDir, `${job.jobId}.log`);
  const logFd = openSync(logPath, 'a');

  const argsJson = JSON.stringify({
    path: auditPath,
  });
  const defaultsJson = JSON.stringify({
    defaultMinSeverity: 'high',
    defaultGenerateCodeMap: false,
  });

  patchLedgerRun(db.rawDb, job.jobId, { stderrLog: logPath });

  const { launchDetachedAudit } = await import('./detachedAudit.js');
  await launchDetachedAudit({ jobId: job.jobId, argsJson, defaultsJson, logFd });

  console.log(chalk.green(`✓ Audit detached (job ${job.jobId})`));
  console.log(chalk.gray(`  Monitor: code-auditor status ${job.jobId}`));
  console.log(chalk.gray(`  Results: code-auditor result ${job.jobId}`));
  console.log(chalk.gray(`  Log:     ${logPath}`));
}

program
  .command('status <jobId>')
  .description('Show a detached audit job status, progress, and staleness')
  .option('-p, --path <path>', 'Project root containing the job (default: cwd)', process.cwd())
  .option('--json', OPTION_OUTPUT_AS_JSON)
  .action(async (jobId: string, options: { path: string; json?: boolean }) => {
    try {
      const { getLedgerRun, reclaimStaleRunning, computeStaleness } = await import('./ledger.js');
      const { jobLeaseTtlMs } = await import('./mcpAuditJobs.js');
      const projectRoot = resolve(options.path);
      const db = CodeIndexDB.getInstance(undefined, projectRoot);
      await db.initialize();

      reclaimStaleRunning(db.rawDb, projectRoot, jobLeaseTtlMs());

      const run = getLedgerRun(db.rawDb, jobId);
      if (!run) {
        console.error(chalk.red(`Job not found: ${jobId}`));
        process.exit(1);
      }

      const staleness = run.projectRoot ? computeStaleness(db.rawDb, jobId, run.projectRoot) : null;

      if (options.json) {
        process.stdout.write(JSON.stringify({ ...run, staleness }, null, 2) + '\n');
        return;
      }

      let progress = '';
      if (run.progressJson) {
        try {
          const p = JSON.parse(run.progressJson) as { phase?: string; message?: string; current?: number; total?: number };
          progress = [p.phase, p.message].filter(Boolean).join(' — ');
          if (p.total != null) progress += ` (${p.current ?? 0}/${p.total})`;
        } catch {
          progress = '';
        }
      }

      console.log(chalk.blue(`Job ${jobId}`));
      console.log(`  status:   ${spec41StatusBadge(run.status)}`);
      console.log(`  path:     ${run.projectRoot ?? run.target}`);
      console.log(`  created:  ${run.timestamp}`);
      if (run.startedAt) console.log(`  started:  ${run.startedAt}`);
      if (run.finishedAt) console.log(`  finished: ${run.finishedAt}`);
      if (run.durationMs) console.log(`  duration: ${run.durationMs}ms`);
      if (progress) console.log(`  progress: ${progress}`);
      if (run.error) console.log(chalk.red(`  error:    ${run.error}`));
      if (run.stderrLog) console.log(chalk.gray(`  log:      ${run.stderrLog}`));
      if (run.contentHash) console.log(chalk.gray(`  content:  ${run.contentHash.slice(0, 12)} (${run.filesCount} files)`));
      spec41RenderStaleness(staleness);
    } catch (error) {
      console.error(chalk.red('Error:'), error);
      process.exit(1);
    }
  });

program
  .command('result <jobId>')
  .description('Query a detached audit run: findings or per-rule coverage')
  .option('-p, --path <path>', 'Project root containing the job (default: cwd)', process.cwd())
  .option('--rule <rule>', 'Filter by rule id')
  .option('--analyzer <analyzer>', 'Filter by analyzer')
  .option('--file <file>', 'Filter by file path (substring match)')
  .option('--severity <severity>', 'Filter by severity (critical|severe|high)')
  .option('--state [state]', 'Query coverage by state (fired|clean|notApplicable|cannot-fire|incomplete); omit value for all')
  .option('--count', 'Group findings by analyzer/rule with counts')
  .option('--limit <n>', 'Max findings to return (0 = unbounded)', '50')
  .option('--offset <n>', 'Findings offset', '0')
  .option('--stale', 'Force full content re-hash for staleness')
  .option('--json', OPTION_OUTPUT_AS_JSON)
  .action(
    async (
      jobId: string,
      options: {
        path: string;
        rule?: string;
        analyzer?: string;
        file?: string;
        severity?: string;
        state?: string | boolean;
        count?: boolean;
        limit: string;
        offset: string;
        stale?: boolean;
        json?: boolean;
      },
    ) => {
      try {
        const { getLedgerRun, queryLedgerFindings, queryLedgerCoverage, computeStaleness } = await import('./ledger.js');
        const projectRoot = resolve(options.path);
        const db = CodeIndexDB.getInstance(undefined, projectRoot);
        await db.initialize();

        const run = getLedgerRun(db.rawDb, jobId);
        if (!run) {
          console.error(chalk.red(`Job not found: ${jobId}`));
          process.exit(1);
        }

        const staleness = run.projectRoot
          ? computeStaleness(db.rawDb, jobId, run.projectRoot, { full: !!options.stale })
          : null;

        // A finding read must never be silent about the tree it was computed
        // against (Spec 41 R3): carry the staleness marker in human output too.
        if (!options.json) spec41RenderStaleness(staleness);

        if (options.state !== undefined) {
          const stateFilter = typeof options.state === 'string' ? (options.state as import('./types.js').RuleCoverageState) : undefined;
          const rows = queryLedgerCoverage(db.rawDb, jobId, {
            ...(stateFilter ? { state: stateFilter } : {}),
            ...(options.rule ? { rule: options.rule } : {}),
            ...(options.analyzer ? { analyzer: options.analyzer } : {}),
          });
          if (options.json) {
            process.stdout.write(JSON.stringify({ runId: jobId, staleness, coverage: rows }, null, 2) + '\n');
          } else {
            console.log(chalk.blue(stateFilter ? `Coverage — ${stateFilter}` : 'Coverage — all states'));
            for (const r of rows) {
              const reason = r.reason ? chalk.gray(`  (${r.reason})`) : '';
              console.log(`  ${r.analyzer}/${r.ruleId}: ${r.state} × ${r.count}${reason}`);
            }
            if (rows.length === 0) console.log(chalk.gray('  (no rows)'));
          }
          return;
        }

        const findingFilter = {
          ...(options.rule ? { rule: options.rule } : {}),
          ...(options.analyzer ? { analyzer: options.analyzer } : {}),
          ...(options.file ? { file: options.file } : {}),
          ...(options.severity ? { severity: options.severity } : {}),
        };

        if (options.count) {
          const groups = queryLedgerFindings(db.rawDb, jobId, { ...findingFilter, count: true }) as Array<{
            group: string;
            count: number;
          }>;
          if (options.json) {
            process.stdout.write(JSON.stringify({ runId: jobId, staleness, groups }, null, 2) + '\n');
          } else {
            console.log(chalk.blue('Findings by analyzer/rule'));
            for (const g of groups) console.log(`  ${g.count}\t${g.group}`);
            if (groups.length === 0) console.log(chalk.gray('  (no findings)'));
          }
          return;
        }

        const limit = options.limit === '0' ? 0 : parseInt(options.limit, 10) || 50;
        const offset = parseInt(options.offset, 10) || 0;
        const findings = queryLedgerFindings(db.rawDb, jobId, { ...findingFilter, limit, offset }) as Array<
          import('./ledger.js').LedgerFindingRecord
        >;

        if (options.json) {
          const nextOffset = limit > 0 && findings.length === limit ? offset + limit : null;
          process.stdout.write(
            JSON.stringify({ runId: jobId, staleness, count: findings.length, nextOffset, findings }, null, 2) + '\n',
          );
        } else {
          console.log(chalk.blue(`Findings (${findings.length} shown)`));
          for (const f of findings) {
            const loc = f.line != null ? `${f.file}:${f.line}` : f.file;
            const paint = spec41SeverityColor(f.severity);
            console.log(`  ${paint(f.severity)} ${chalk.gray(loc)} [${f.analyzer}/${f.rule}] ${f.message}`);
          }
          if (findings.length === 0) console.log(chalk.gray('  (no findings)'));
          if (limit > 0 && findings.length === limit) {
            console.log(chalk.gray(`  next offset: ${offset + limit} (use --offset ${offset + limit})`));
          }
        }
      } catch (error) {
        console.error(chalk.red('Error:'), error);
        process.exit(1);
      }
    },
  );

program
  .command('jobs')
  .description('List detached audit jobs with staleness badges')
  .option('-p, --path <path>', 'Project root (default: cwd)', process.cwd())
  .option('--prune', 'Delete all but the newest runs for this project')
  .option('--keep <n>', 'Runs to keep when --prune is set', '10')
  .option('--limit <n>', 'Runs to display (staleness computed for these)', '20')
  .option('--json', OPTION_OUTPUT_AS_JSON)
  .action(
    async (options: { path: string; prune?: boolean; keep: string; limit: string; json?: boolean }) => {
      try {
        const { listLedgerRuns, reclaimStaleRunning, pruneLedgerRuns, computeStaleness } = await import('./ledger.js');
        const { jobLeaseTtlMs } = await import('./mcpAuditJobs.js');
        const projectRoot = resolve(options.path);
        const db = CodeIndexDB.getInstance(undefined, projectRoot);
        await db.initialize();

        reclaimStaleRunning(db.rawDb, projectRoot, jobLeaseTtlMs());

        if (options.prune) {
          const keep = parseInt(options.keep, 10) || 10;
          const n = pruneLedgerRuns(db.rawDb, projectRoot, keep);
          console.log(chalk.green(`✓ Pruned ${n} run(s) — keeping ${keep} newest`));
        }

        const limit = parseInt(options.limit, 10) || 20;
        const runs = listLedgerRuns(db.rawDb, projectRoot).slice(0, limit);

        const withStaleness = runs.map((run) => {
          let staleness = null;
          if (run.projectRoot && run.contentHash) {
            staleness = computeStaleness(db.rawDb, run.runId, run.projectRoot);
          }
          return { ...run, staleness };
        });

        if (options.json) {
          process.stdout.write(JSON.stringify(withStaleness, null, 2) + '\n');
          return;
        }

        if (withStaleness.length === 0) {
          console.log(chalk.gray('No jobs yet — run `code-auditor audit --detach` first.'));
          return;
        }

        console.log(chalk.blue(`Jobs (${withStaleness.length} newest)`));
        for (const run of withStaleness) {
          const badge = run.staleness?.stale
            ? chalk.yellow('stale')
            : run.staleness
              ? chalk.green('current')
              : chalk.gray('n/a');
          console.log(`  ${spec41StatusBadge(run.status)}  ${chalk.cyan(run.runId)}  [${badge}]`);
          console.log(`    ${run.projectRoot ?? run.target}  ${run.timestamp}`);
          if (run.error) console.log(`    ${chalk.red(run.error)}`);
        }
      } catch (error) {
        console.error(chalk.red('Error:'), error);
        process.exit(1);
      }
    },
  );

// ── Conventions command — Spec 12 R3 ────────────────────────────────────────
const conventionsCmd = program
  .command('conventions')
  .description('List mined codebase conventions and propose enforceable rules');

conventionsCmd
  .command('list')
  .description('List mined conventions from the code index')
  .option('--domain <domain>', 'Filter by domain: usage-pair, import-form, error-handling, export-shape, naming')
  .option('--json', OPTION_OUTPUT_AS_JSON)
  .action(async (options) => {
    try {
      const db = CodeIndexDB.getInstance();
      await db.initialize();
      const rawDb = db.rawDb;

      let sql = 'SELECT * FROM conventions';
      let params: any[] = [];
      if (options.domain) {
        sql += ' WHERE domain = ?';
        params = [options.domain];
      }
      sql += ' ORDER BY domain, directory, confidence DESC';

      const conventions = rawDb.prepare(sql).all(...params) as any[];

      if (options.json) {
        process.stdout.write(JSON.stringify(conventions, null, 2) + '\n');
      } else if (conventions.length === 0) {
        console.log(chalk.gray('No conventions mined yet. Run a full audit or index sync first.'));
      } else {
        // Group by domain for display
        const byDomain = new Map<string, any[]>();
        for (const c of conventions) {
          const list = byDomain.get(c.domain) ?? [];
          list.push(c);
          byDomain.set(c.domain, list);
        }
        console.log(chalk.blue(`Mined conventions (${conventions.length} total):\n`));
        for (const [domain, list] of byDomain) {
          console.log(chalk.bold(`  ${domain} (${list.length})`));
          for (const c of list.slice(0, 5)) {
            const exemplar = c.exemplar_file
              ? ` (exemplar: ${c.exemplar_file}${c.exemplar_line ? `:${c.exemplar_line}` : ''})`
              : '';
            const pct = Math.round(c.confidence * 100);
            const desc =
              domain === 'usage-pair'
                ? `${c.antecedent} → ${c.consequent}`
                : domain === 'import-form'
                  ? `${c.antecedent} → ${c.consequent}`
                  : domain === 'error-handling'
                    ? `shape: ${c.pattern}`
                    : domain === 'export-shape'
                      ? `form: ${c.pattern}`
                      : `case: ${c.pattern}`; // naming
            const dir = c.directory ? `  [${c.directory}]` : '';
            console.log(`    ${desc}  ${pct}% (${c.support}/${c.total_cases})${dir}${exemplar}`);
          }
          if (list.length > 5) {
            console.log(chalk.gray(`    ... and ${list.length - 5} more`));
          }
          console.log('');
        }
      }
    } catch (error) {
      console.error(chalk.red('Error:'), error);
      process.exit(1);
    }
  });

conventionsCmd
  .command('propose')
  .description('Emit ready-to-paste .codeauditor.json rules for conventions the codebase keeps without exception')
  .option('--domain <domain>', 'Only consider conventions of this domain (only naming maps to a rule kind)')
  .option('--json', OPTION_OUTPUT_AS_JSON)
  .action(async (options) => {
    try {
      const db = CodeIndexDB.getInstance();
      await db.initialize();
      const projectRoot = discoverProjectRoot(process.cwd());
      // Module boundaries are mined from the import graph, which an audit
      // writes and `index sync` does not: build it (and re-mine) when missing,
      // so a boundary is never left out just because only `index sync` ran.
      if (!hasImportGraph(db.rawDb)) {
        await initParsers();
        await createAuditRunner({ projectRoot }).run();
      }
      const all = db.rawDb.prepare('SELECT * FROM conventions ORDER BY domain, directory, confidence DESC').all() as ConventionRow[];
      const rows = options.domain ? all.filter((c) => c.domain === options.domain) : all;
      // The engine is the judge of whether a rule holds: the candidates run on
      // today's code and only those that report nothing are kept.
      const { rules, dropped, skipped } = await heldProposals(rows, projectRoot);

      if (options.json) {
        process.stdout.write(JSON.stringify(rules, null, 2) + '\n');
        return;
      }
      if (rules.length === 0) {
        console.log(chalk.gray(`No proposals: none of the ${rows.length} mined conventions is a naming convention every case follows (support ≥ ${DEFAULT_CONVENTIONS_CONFIG.minCorpus}).`));
      } else {
        console.log(chalk.blue(`Proposed rules (${rules.length}) — each holds for every export today:\n`));
        console.log(JSON.stringify(rules, null, 2).split('\n').map(l => `  ${l}`).join('\n'));
        console.log(chalk.gray('\n# Copy the rule objects above into the "rules" array in .codeauditor.json'));
      }
      for (const d of dropped) {
        console.log(chalk.gray(`Not proposed: ${d.rule.kind === 'naming' ? d.rule.path : d.rule.from} — ${d.rule.message.replace(/ \(all.*$/, '')} would report ${d.findings} existing finding(s), e.g. ${d.example ?? '?'}`));
      }
      console.log(chalk.gray(`Not proposed: ${skipped.notUniversal} with exceptions or under ${DEFAULT_CONVENTIONS_CONFIG.minCorpus} cases, ${skipped.notMappable} with no rule kind (import-form, usage-pair, error-handling, export-shape), ${skipped.outsideProject} outside the project.`));
    } catch (error) {
      console.error(chalk.red('Error:'), error);
      process.exit(1);
    }
  });

// Init command — offer the rules the code already keeps, write the accepted ones
program
  .command('init')
  .description('Offer up to 10 rules your code already follows without exception, and write the ones you accept to .codeauditor.json as gating invariants')
  .option('--limit <n>', 'Most rules to offer', '10')
  .action(async (options) => {
    try {
      const projectRoot = discoverProjectRoot(process.cwd());
      const limit = Math.max(1, Number.parseInt(String(options.limit), 10) || 10);
      await runInit(projectRoot, {
        interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
        confirm: async (message) => {
          const { ok } = await inquirer.prompt({ ok: { type: 'confirm', message, default: false } } as never) as { ok: boolean };
          return ok;
        },
        log: (line) => console.log(line),
      }, { limit, newConfig: () => ({ $schema: 'https://unpkg.com/code-auditor-mcp/dist/invariant-rules.schema.json', rules: [] }) });
    } catch (error) {
      console.error(chalk.red('Error:'), error instanceof Error ? error.message : error);
      process.exit(1);
    }
  });

// Install command — copy skill folder to agent-specific paths
program
  .command('install')
  .description('Install the code-auditor skill for AI coding tools')
  .option('--agent <agent>', 'Target agent: claude, cursor, codex, gemini, agents, zcode, or all', 'all')
  .option('--scope <scope>', 'Install scope: user (~) or project (.)', 'user')
  .option('--hooks', 'Offer hook wiring (default)', true)
  .option('--no-hooks', 'Skip hook wiring prompt')
  .option('--list', 'Print the support matrix and exit')
  .action(async (options) => {
    try {
      const { runInstall } = await import('./installer.js');
      await runInstall({
        agent: options.agent,
        scope: options.scope as 'user' | 'project',
        hooks: options.hooks,
        list: options.list,
      });
      // Nudge an undecided user toward the one-time telemetry choice. Only after
      // a real install (not `--list`), and never once they've already decided.
      if (!options.list && !telemetryStatus().decided) {
        console.log(
          'Anonymous dismissal feedback is off. Run `code-audit telemetry enable` to opt in, or `code-audit telemetry disable` to decline.',
        );
      }
    } catch (error) {
      console.error(chalk.red('Error:'), error);
      process.exit(1);
    }
  });

// ── Architecture command — Spec 14 R3/R4 ────────────────────────────────
program
  .command('architecture')
  .description('Analyze import graph: community detection, directory purity, Martin instability metrics')
  .option('--path <dir>', OPTION_PROJECT_PATH, process.cwd())
  .option('--json', OPTION_OUTPUT_AS_JSON)
  .option('--format <format>', 'Output format: dot or mermaid (import graph colored by community)')
  .action(async (options) => {
    try {
      const db = CodeIndexDB.getInstance();
      await db.initialize();
      const rawDb = db.rawDb;

      const {
        buildImportGraphFromCache,
        detectCommunities,
        computeDirectoryPurity,
        computeMartinMetrics,
      } = await import('./graph/importGraph.js');

      const importGraph = buildImportGraphFromCache(rawDb);

      if (importGraph.filePaths.size === 0) {
        if (options.json) {
          process.stdout.write(JSON.stringify({ error: 'No import graph data. Run a full sync first.' }) + '\n');
        } else {
          console.log(chalk.gray('No import graph data. Run a full sync (code-audit index sync) first.'));
        }
        return;
      }

      const communities = detectCommunities(importGraph.adjacency, importGraph.filePaths);
      const purity = computeDirectoryPurity(communities.communities, importGraph.filePaths);
      const martin = computeMartinMetrics(rawDb, importGraph);

      if (options.format === 'dot' || options.format === 'mermaid') {
        // Emit import graph colored by community
        const { importGraphToDot, importGraphToMermaid } = await import('./graph/outputFormatter.js');

        if (options.format === 'dot') {
          const dot = importGraphToDot(importGraph, {
            label: 'Import Graph — Colored by Community',
            communities: communities.communities,
            rankdir: 'LR',
            showWeights: true,
            legend: true,
          });
          process.stdout.write(dot);
        } else {
          const mermaid = importGraphToMermaid(importGraph, {
            label: 'Import Graph — Colored by Community',
            communities: communities.communities,
            showWeights: true,
          });
          process.stdout.write(mermaid);
        }
        return;
      }

      if (options.json) {
        process.stdout.write(JSON.stringify({
          communityCount: communities.communityCount,
          modularity: Math.round(communities.modularity * 10000) / 10000,
          directoryPurity: purity.directoryPurities.map(d => ({
            directory: d.directory,
            totalFiles: d.totalFiles,
            pluralityCommunity: d.pluralityCommunity,
            pluralityCount: d.pluralityCount,
            purity: Math.round(d.purity * 10000) / 10000,
          })),
          splitCandidates: purity.splitCandidates.map(s => ({
            directory: s.directory,
            communities: s.communities,
            fileCounts: s.fileCounts,
          })),
          mergeCandidates: purity.mergeCandidates.map(m => ({
            directories: m.directories,
            community: m.community,
            fileCount: m.fileCount,
          })),
          agreementScore: Math.round(purity.agreementScore * 10000) / 10000,
          martinMetrics: martin.map(m => ({
            directory: m.directory,
            ce: m.ce,
            ca: m.ca,
            instability: Math.round(m.instability * 10000) / 10000,
            abstractness: Math.round(m.abstractness * 10000) / 10000,
            distanceFromMain: Math.round(m.distanceFromMain * 10000) / 10000,
          })),
        }, null, 2) + '\n');
      } else {
        // Community summary
        console.log(chalk.blue('🏗️  Architecture Analysis\n'));
        console.log(chalk.bold('Community Detection (Louvain):'));
        console.log(chalk.gray(`  ${communities.communityCount} communities detected (modularity: ${communities.modularity.toFixed(4)})`));

        // Directory Purity
        if (purity.directoryPurities.length > 0) {
          console.log(chalk.bold('\nDirectory Purity (agreement score: ') + chalk.yellow(purity.agreementScore.toFixed(2)) + chalk.bold(')\n'));
          console.log(chalk.gray(
            '  Directory                                  Files  Plurality  Purity'
          ));
          console.log(chalk.gray(
            '  ─────────                                  ─────  ─────────  ──────'
          ));
          for (const d of purity.directoryPurities) {
            const dirName = d.directory.length > 40 ? '...' + d.directory.slice(-37) : d.directory.padEnd(40);
            const files = String(d.totalFiles).padStart(5);
            const comm = String(d.pluralityCommunity).padStart(9);
            const pur = (d.purity * 100).toFixed(0).padStart(4) + '%';
            const purColor = d.purity >= 0.8 ? chalk.green(pur) : d.purity >= 0.5 ? chalk.yellow(pur) : chalk.red(pur);
            console.log(`  ${chalk.dim(dirName)}  ${files}  ${comm}  ${purColor}`);
          }
        }

        // Split Candidates
        if (purity.splitCandidates.length > 0) {
          console.log(chalk.bold('\n🔀 Split Candidates (directories spanning ≥2 communities):'));
          for (const s of purity.splitCandidates) {
            console.log(chalk.yellow(`  ${s.directory}`));
            for (let i = 0; i < s.communities.length; i++) {
              console.log(chalk.gray(`    Community ${s.communities[i]}: ${s.fileCounts[i]} files`));
            }
          }
        }

        // Merge Candidates
        if (purity.mergeCandidates.length > 0) {
          console.log(chalk.bold('\n🔗 Merge Candidates (one community dominating ≥2 directories):'));
          for (const m of purity.mergeCandidates) {
            const dirs = m.directories.join(', ');
            console.log(chalk.green(`  Community ${m.community}: ${dirs} (${m.fileCount} files)`));
          }
        }

        // Martin Metrics
        console.log(chalk.bold('\nMain-Sequence Distance (Martin Metrics):\n'));
        if (martin.length === 0) {
          console.log(chalk.gray('  No directory-level metrics available.'));
        } else {
          console.log(chalk.gray(
            '  Directory                                  Ce   Ca     I     A    |D|'
          ));
          console.log(chalk.gray(
            '  ─────────                                  ──   ──   ────  ────  ────'
          ));
          // Sort by distance from main sequence descending
          const sorted = [...martin].sort((a, b) => b.distanceFromMain - a.distanceFromMain);
          for (const m of sorted.slice(0, 30)) {
            const dirName = m.directory.length > 40 ? '...' + m.directory.slice(-37) : m.directory.padEnd(40);
            const ce = String(m.ce).padStart(3);
            const ca = String(m.ca).padStart(3);
            const inst = m.instability.toFixed(2).padStart(5);
            const abst = m.abstractness.toFixed(2).padStart(5);
            const dist = m.distanceFromMain.toFixed(2).padStart(5);
            const distColor = m.distanceFromMain <= 0.3 ? chalk.green(dist) : m.distanceFromMain <= 0.5 ? chalk.yellow(dist) : chalk.red(dist);
            console.log(`  ${chalk.dim(dirName)}  ${ce}  ${ca}  ${inst}  ${abst}  ${distColor}`);
          }
          console.log(chalk.gray('\n  Ce = efferent couplings, Ca = afferent couplings'));
          console.log(chalk.gray('  I = Ce/(Ca+Ce), A = abstractness, |D| = |A+I−1|'));
          console.log(chalk.gray('  Ideal: |D| → 0 (close to main sequence)'));
        }
      }
    } catch (error) {
      console.error(chalk.red('Error:'), error);
      process.exit(1);
    }
  });

// Cursor hook adapter — postToolUse (Write matcher) → scoped audit → additional_context + exit 2
// Verified 2026-07-20: cursor.com/docs/hooks + cursor.com/docs/reference/third-party-hooks
program
  .command('cursor-hook')
  .description('Internal: Cursor postToolUse hook adapter (blocks edits with critical violations via additional_context)')
  .action(async () => {
    try {
      const { main } = await import('./hooks/cursor.js');
      await main();
    } catch (error) {
      console.error(chalk.red('Error:'), error);
      process.exit(1);
    }
  });

// Codex hook adapter — stdin JSON → diff-scoped audit → stdout JSON (blocking)
program
  .command('codex-hook')
  .description('Internal: Codex PostToolUse hook adapter (reads stdin JSON, runs audit, exits 2 on critical violations)')
  .action(async () => {
    try {
      const { main } = await import('./hooks/codex.js');
      await main();
    } catch (error) {
      console.error(chalk.red('Error:'), error);
      process.exit(1);
    }
  });

// ── Coverage command — Spec 15 R4 ─────────────────────────────────────

const coverageCmd = program
  .command('coverage')
  .description('Import and report test coverage data');

coverageCmd
  .command('import')
  .description('Import a coverage file (lcov .info, Istanbul JSON, or a Go cover profile)')
  .argument('<path>', 'Path to the coverage file')
  .option('--project-root <path>', 'Project root for resolving relative paths', process.cwd())
  .action(async (filePath: string, options: { projectRoot: string }) => {
    try {
      const { importCoverageFile } = await import('./coverage/coverageService.js');
      const result = await importCoverageFile(filePath, options.projectRoot);
      console.log(chalk.green(`Imported ${result.format} coverage:`));
      console.log(`  Format:        ${result.format}`);
      console.log(`  Files:         ${result.filesImported}`);
      console.log(`  Entries:       ${result.entriesImported}`);
      console.log(`  Source:        ${result.source}`);
    } catch (error) {
      console.error(chalk.red('Error:'), error);
      process.exit(1);
    }
  });

coverageCmd
  .command('by-risk', { isDefault: true })
  .description('Show coverage rate by risk decile')
  .option('--json', OPTION_OUTPUT_AS_JSON)
  .option('--project-root <path>', 'Project whose coverage to report', process.cwd())
  .action(async (options: { json?: boolean; projectRoot: string }) => {
    try {
      const { generateCoverageReport } = await import('./coverage/coverageService.js');
      const report = await generateCoverageReport(options.projectRoot);

      if (options.json) {
        process.stdout.write(JSON.stringify(report, null, 2) + '\n');
        return;
      }

      console.log(chalk.blue(`Coverage Report:\n`));
      console.log(`  Total functions:     ${report.totalFunctions}`);
      console.log(`  Covered functions:   ${report.coveredFunctions}`);
      console.log(`  Coverage rate:       ${(report.coverageRate * 100).toFixed(1)}%`);
      if (report.staleImport) {
        console.log(chalk.yellow(`  ⚠ Coverage data is stale — sync index and re-import`));
      }

      console.log(chalk.blue(`\n  By Risk Decile:`));
      if (report.byRiskDecile.length === 0) {
        console.log(chalk.gray('    No data available. Run a full audit with hotspot scoring first.'));
      } else {
        for (const d of report.byRiskDecile) {
          const bar = renderBar(d.rate, 20);
          console.log(
            `    Decile ${String(d.decile).padStart(2)}: ${bar} ${(d.rate * 100).toFixed(0)}% ` +
            `(${d.covered}/${d.total})`,
          );
        }
      }

      console.log(chalk.blue(`\n  Untested Top-Risk Functions:`));
      if (report.untestedTopDecile.length === 0) {
        console.log(chalk.green('    All top-risk functions have coverage.'));
      } else {
        for (const fn of report.untestedTopDecile.slice(0, 10)) {
          console.log(
            `    ${chalk.yellow('⚠')} ${fn.functionName} (risk: ${fn.riskScore.toFixed(3)}) — ${fn.filePath}`,
          );
        }
        if (report.untestedTopDecile.length > 10) {
          console.log(chalk.gray(`    ... and ${report.untestedTopDecile.length - 10} more`));
        }
      }
    } catch (error) {
      console.error(chalk.red('Error:'), error);
      process.exit(1);
    }
  });

// print-config command — effective config with source attribution (Spec 38 R1)
program
  .command('print-config <file>')
  .description('Print the effective config for a file, naming the source of every value')
  .option('-p, --path <path>', OPTION_PROJECT_PATH, process.cwd())
  .option('--json', OPTION_OUTPUT_AS_JSON)
  .option('--preset <id>', 'Apply a shareable preset (repeatable)', (v: string, prev: string[]) => prev.concat([v]), [])
  .action(async (file, options) => {
    try {
      const pathModule = await import('path');
      const { loadConfig, resolveProjectConfig } = await import('./config/configLoader.js');
      const {
        computeEffectiveConfig,
        computeTopLevelConfig,
      } = await import('./config/effectiveConfig.js');
      const { getPreset, PRESET_IDS } = await import('./presets/presets.js');
      const { readProjectLintThresholds, thresholdsToAnalyzerConfig } = await import('./config/lintConfigReader.js');

      const projectRoot = pathModule.resolve(options.path);
      const filePath = pathModule.resolve(file);
      // The effective config through the same resolver the audit uses
      // (`resolveProjectConfig`: walk up for `.codeauditor.json`, defaults with
      // or without one). An invalid config is an error here exactly as it is
      // for the audit — never silently shown as defaults.
      const resolved = await resolveProjectConfig(projectRoot);
      const configPath = resolved.configPath;
      const config: any = resolved.config;

      // Pristine defaults: the same loader with no config file, normalized
      // against the directory the real config's paths resolve against, so path
      // keys compare cleanly instead of reading as "user-set".
      const pristineBase = configPath ? pathModule.dirname(configPath) : projectRoot;
      const pristine: any = (await loadConfig({ projectRoot: pristineBase })).config;

      const analyzerConfigs = (config.analyzerConfigs ?? {}) as Record<string, unknown>;
      const pathProfiles = (config.pathProfiles ?? []) as any[];

      // Resolve --preset ids to ordered preset objects (Spec 38 R4). Unknown
      // ids are a hard error, not a silent skip.
      const presetIds: string[] = Array.isArray(options.preset) ? options.preset : (options.preset ? [options.preset] : []);
      for (const id of presetIds) {
        if (!getPreset(id)) {
          console.error(chalk.red(`Error: unknown preset "${id}". Available: ${PRESET_IDS.join(', ')}`));
          process.exit(1);
        }
      }
      const presets = presetIds.map((id) => getPreset(id)!);

      // Spec 50 R2 — read the project's own lint config so size thresholds sourced
      // from ESLint are named `project-lint-config` rather than `default`.
      const lintResult = await readProjectLintThresholds(projectRoot);
      const lintConfig = lintResult ? thresholdsToAnalyzerConfig(lintResult.thresholds) : {};

      const effective = computeEffectiveConfig({
        filePath,
        projectRoot,
        analyzerConfigs,
        pathProfiles,
        presets,
        lintConfig,
      });

      const topLevel = computeTopLevelConfig(
        pristine as Record<string, unknown>,
        config as Record<string, unknown>,
      );

      if (options.json) {
        process.stdout.write(JSON.stringify({
          file: filePath,
          projectRoot,
          configPath,
          presets: presetIds,
          lintConfigPath: lintResult?.configPath ?? null,
          matchedProfiles: effective.matchedProfiles,
          excludeFromGate: effective.excludeFromGate ?? null,
          topLevel,
          analyzers: effective.analyzers,
        }, null, 2) + '\n');
        return;
      }

      console.log(chalk.blue('🔧 Effective Config'));
      console.log(chalk.gray('════════════════════════════════════════════════════'));
      console.log(`${chalk.bold('file:')}        ${effective.relativePath}`);
      console.log(`${chalk.bold('project root:')} ${projectRoot}`);
      console.log(`${chalk.bold('presets:')}     ${presetIds.length > 0 ? presetIds.join(', ') : chalk.gray('(none)')}`);
      console.log(`${chalk.bold('lint config:')} ${lintResult?.configPath ? chalk.cyan(lintResult.configKind) + ' ' + chalk.dim(lintResult.configPath) : chalk.gray('(none — defaults)')}`);
      console.log(`${chalk.bold('profiles:')}    ${effective.matchedProfiles.length > 0 ? effective.matchedProfiles.join(', ') : chalk.gray('(none)')}`);
      if (effective.excludeFromGate) {
        console.log(`${chalk.bold('excludeFromGate:')} ${chalk.yellow('true')}`);
      }

      // Top-level keys
      console.log(chalk.bold('\n── Top-level ──'));
      for (const key of topLevel) {
        const flag = key.differsFromDefault ? chalk.yellow(' [differs from default]') : '';
        console.log(
          `${key.key.padEnd(24)} ${chalk.dim(JSON.stringify(key.value))}  ${chalk.cyan(key.source)}${flag}`,
        );
      }

      // Per-analyzer keys
      for (const analyzer of effective.analyzers) {
        console.log(chalk.bold(`\n── ${analyzer.namespace} ──`));
        for (const key of analyzer.keys) {
          const flag = key.differsFromDefault
            ? chalk.yellow(` [differs from default: ${JSON.stringify(key.defaultValue)}]`)
            : '';
          console.log(
            `${key.key.padEnd(32)} ${chalk.dim(JSON.stringify(key.value))}  ${chalk.cyan(key.source)}${flag}`,
          );
        }
      }
    } catch (error) {
      console.error(chalk.red('Error:'), error);
      process.exit(1);
    }
  });

// Outstanding command (Spec 36 R8) — "what is outstanding" is re-derived from
// the codebase on every invocation, never read from a stored list. The answer a
// compacted agent gets is identical to an uncompacted one because the only input
// is the code itself: run the audit, list the findings. No progress file, no
// tracked count, no state that can drift from the code.
program
  .command('outstanding')
  .description('List outstanding readings, re-derived from the codebase (never a stored list)')
  .option('-p, --path <path>', 'Path to audit', process.cwd())
  .option('--json', 'Output readings as machine-readable JSON')
  .action(async (options) => {
    try {
      await initParsers();

      const runner = createAuditRunner({ projectRoot: options.path });
      const result = await runner.run();

      const violations = Object.values(result.analyzerResults).flatMap(
        (r: any) => r.violations || []
      );

      // Deterministic order — same answer every run, independent of analyzer
      // registration order or any prior agent state. Sort by file, then line,
      // then rule. This is what makes a compacted and uncompacted agent agree.
      const sorted = [...violations].sort((a: any, b: any) => {
        const fa = a.file ?? '';
        const fb = b.file ?? '';
        if (fa !== fb) return fa < fb ? -1 : 1;
        const la = a.line ?? 0;
        const lb = b.line ?? 0;
        if (la !== lb) return la - lb;
        const ra = a.rule ?? '';
        const rb = b.rule ?? '';
        if (ra !== rb) return ra < rb ? -1 : 1;
        return 0;
      });

      if (options.json) {
        const projectDir = resolve(options.path || process.cwd());
        const out = sorted.map((v: any) => {
          let filePath = v.file || '';
          if (filePath.startsWith('/')) {
            const rel = relative(projectDir, filePath);
            if (!rel.startsWith('..') && !isAbsolute(rel)) filePath = rel;
          }
          return {
            rule: v.rule,
            analyzer: v.analyzer || '',
            severity: v.severity,
            file: filePath,
            line: v.line ?? v.start?.line,
            message: v.message,
            resolution: v.resolution ?? null,
          };
        });
        process.stdout.write(JSON.stringify(out, null, 2) + '\n');
        return;
      }

      // Spec 45 A2 — counts plus findings (per analyzer/rule/severity).
      printCountSummary(sorted);
      console.log('');
      for (const v of sorted) {
        const icon =
          v.severity === 'critical' ? '🔴' :
          v.severity === 'severe' ? '🟠' : '🟡';
        console.log(
          `${icon} ${chalk.bold(v.file)}${lineSuffix(v.line)} [${v.rule || v.severity}] ${v.message}`
        );
      }
    } catch (error) {
      console.error(chalk.red('Error:'), error);
      process.exit(1);
    }
  });

/**
 * Render a simple ASCII bar chart.
 */
function renderBar(value: number, width: number): string {
  const filled = Math.round(value * width);
  const empty = width - filled;
  const color = value > 0.8 ? chalk.green : value > 0.5 ? chalk.yellow : chalk.red;
  return color('█'.repeat(filled) + '░'.repeat(empty));
}

// ── Daemon command (Spec 50) ────────────────────────────────────────────
// The daemon is an optimisation, never a dependency (R2). These commands start,
// stop, and inspect it. The hot-path reads — `changed` (the hook gate) and
// `next-file` (the refactor loop) — resolve to a live daemon and fall back
// in-process when it is absent. `audit` stays in-process on purpose: it emits
// full reports (baseline, recommendations, per-category SARIF/HTML) that need
// the complete analyzer results, which the daemon does not serve over its
// findings face (it serves the flattened violation set).

const DAEMON_NOT_READY_EXIT_CODE = 3;

/** R3 — a query while the seed is still running: the status is the answer. */
function reportDaemonIndexing(
  state: { progress?: { filesIndexed: number; filesTotal: number; phase?: string; phaseCurrent?: number; phaseTotal?: number }; retryAfterMs?: number | null; throughputUnknown?: boolean } | undefined,
  json: boolean,
): never {
  const progress = state?.progress;
  const filesIndexed = progress?.filesIndexed ?? 0;
  const filesTotal = progress?.filesTotal ?? 0;
  const phase = progress?.phase ?? 'files';
  const retryAfterMs = state?.retryAfterMs ?? null;
  const throughputUnknown = state?.throughputUnknown ?? false;
  if (json) {
    process.stdout.write(JSON.stringify({
      status: 'indexing',
      progress: { filesIndexed, filesTotal, phase },
      retryAfterMs,
      throughputUnknown,
    }, null, 2) + '\n');
  } else {
    const retry = retryAfterMs != null
      ? `try again in ~${Math.max(1, Math.round(retryAfterMs / 1000))}s`
      : 'check back shortly';
    const phaseDetail =
      phase === 'files'
        ? `${filesIndexed} of ${filesTotal} files`
        : `${phase} phase`;
    console.log(chalk.yellow(`⏳ Daemon indexing — ${phaseDetail}; ${retry}.`));
  }
  process.exit(DAEMON_NOT_READY_EXIT_CODE);
}

const daemonCmd = program
  .command('daemon')
  .description('Manage the per-project code-auditor daemon (Spec 50)')
  .action(() => {
    console.log(chalk.yellow('Use a daemon subcommand:'));
    console.log(chalk.gray('  code-audit daemon start [--foreground]   Start the daemon for this project'));
    console.log(chalk.gray('  code-audit daemon stop                   Ask the daemon to shut down'));
    console.log(chalk.gray('  code-audit daemon status                 Show daemon status'));
  });

daemonCmd
  .command('start')
  .description('Start the daemon for this project (detached by default)')
  .option('-p, --path <path>', OPTION_PROJECT_ROOT, process.cwd())
  .option('-c, --config <config>', OPTION_CONFIGURATION_NAME)
  .option('--foreground', 'Run in the foreground (blocking; useful for debugging)')
  .action(async (options) => {
    try {
      const { resolveDaemonSocketPath } = await import('./dataPaths.js');
      const { isDaemonListening } = await import('./daemon/socketClient.js');
      const projectRoot = resolve(options.path);
      const socketPath = resolveDaemonSocketPath(projectRoot);

      if (await isDaemonListening(socketPath)) {
        console.log(chalk.green('✓ Daemon already running.'));
        return;
      }

      if (options.foreground) {
        const { runDaemonForeground } = await import('./daemon/main.js');
        // `daemon start` is an explicit retry: it runs even after a recent stall.
        await runDaemonForeground({ projectRoot, configName: options.config, foreground: true, retry: true });
        return;
      }

      const { startDaemonDetached } = await import('./daemon/resolve.js');
      startDaemonDetached(projectRoot, options.config, true);
      console.log(chalk.green('✓ Daemon started (detached).'));
      console.log(chalk.gray(`  Socket: ${socketPath}`));
      console.log(chalk.gray('  It indexes on startup — `code-audit daemon status` to watch.'));
    } catch (error) {
      console.error(chalk.red('Error:'), error);
      process.exit(1);
    }
  });

daemonCmd
  .command('stop')
  .description('Ask the daemon to shut down')
  .option('-p, --path <path>', OPTION_PROJECT_ROOT, process.cwd())
  .action(async (options) => {
    try {
      const { resolveDaemonSocketPath } = await import('./dataPaths.js');
      const { isDaemonListening } = await import('./daemon/socketClient.js');
      const { requestDaemonShutdown } = await import('./daemon/resolve.js');
      const socketPath = resolveDaemonSocketPath(resolve(options.path));
      if (!(await isDaemonListening(socketPath))) {
        console.log(chalk.gray('No daemon running.'));
        return;
      }
      await requestDaemonShutdown(socketPath);
      console.log(chalk.green('✓ Shutdown requested.'));
    } catch (error) {
      console.error(chalk.red('Error:'), error);
      process.exit(1);
    }
  });

daemonCmd
  .command('status')
  .description('Show daemon status')
  .option('-p, --path <path>', OPTION_PROJECT_ROOT, process.cwd())
  .option('--json', OPTION_OUTPUT_AS_JSON)
  .action(async (options) => {
    try {
      const { resolveDaemon } = await import('./daemon/resolve.js');
      const { resolveDaemonSocketPath } = await import('./dataPaths.js');
      const projectRoot = resolve(options.path);
      const resolved = await resolveDaemon(projectRoot);
      const socketPath = resolveDaemonSocketPath(projectRoot);

      if (options.json) {
        process.stdout.write(JSON.stringify({
          running: resolved.mode !== 'absent',
          mode: resolved.mode,
          socketPath,
          ...(resolved.state && { state: resolved.state }),
        }, null, 2) + '\n');
        return;
      }

      if (resolved.mode === 'absent') {
        console.log(chalk.gray('No daemon running.'));
        console.log(chalk.gray('Start one: code-audit daemon start'));
        return;
      }
      if (resolved.mode === 'not-ready') {
        reportDaemonIndexing(resolved.state, false);
        return;
      }
      console.log(chalk.green('✓ Daemon ready.'));
      console.log(chalk.gray(`  Socket: ${socketPath}`));
    } catch (error) {
      console.error(chalk.red('Error:'), error);
      process.exit(1);
    }
  });

/**
 * Run the CLI on `argv` (process.argv shape: node, script, ...args) and
 * resolve once the command's action has finished.
 * @param argv - The full argument vector.
 * @returns A promise that settles when the command completes.
 */
export async function main(argv: string[]): Promise<void> {
  if (!argv.slice(2).length) {
    program.outputHelp();
    return;
  }
  await program.parseAsync(argv);
}

/** Whether this module is the process's entry script (not imported by a test). */
function isEntryScript(): boolean {
  const script = process.argv[1];
  if (!script) return false;
  try {
    return realpathSync(script) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

/**
 * Make stdout and stderr write synchronously. On macOS (and any POSIX but Linux) a pipe is
 * written asynchronously, and the commands end in `process.exit`, which drops what has not
 * drained: `changed --json | hook` received the first 64 KB of the report, cut off mid-JSON,
 * exactly when it exits 2 for a blocking finding. A file or a TTY is already synchronous.
 */
function writeStdioSynchronously(): void {
  for (const stream of [process.stdout, process.stderr]) {
    const handle: unknown = Reflect.get(stream, '_handle');
    if (canSetBlocking(handle)) handle.setBlocking(true);
  }
}

/** Whether a stream's native handle (a pipe's, a TTY's) offers `setBlocking`; a file's has none. */
function canSetBlocking(handle: unknown): handle is { setBlocking(blocking: boolean): void } {
  return typeof handle === 'object' && handle !== null && typeof Reflect.get(handle, 'setBlocking') === 'function';
}

if (isEntryScript()) {
  writeStdioSynchronously();
  main(process.argv).catch((error) => {
    console.error(chalk.red('Error:'), error);
    process.exit(1);
  });
}

/**
 * Rule kind metadata for interactive mode.
 */
interface RuleKindInfo {
  kind: string;
  label: string;
  description: string;
  requiredFields: string[];
}

const RULE_KINDS: RuleKindInfo[] = [
  {
    kind: 'import-ban',
    label: 'Import Ban — forbid importing a specific module',
    description: 'No file may import the banned module (e.g. deprecated packages, legacy libraries).',
    requiredFields: ['module'],
  },
  {
    kind: 'call-constraint',
    label: 'Call Constraint — restrict who can call a function',
    description: 'Only allow or deny specific callers from invoking a function.',
    requiredFields: ['callee'],
  },
  {
    kind: 'module-boundary',
    label: 'Module Boundary — enforce layer isolation',
    description: 'Files matching a "from" glob may not import from files matching a "to" glob.',
    requiredFields: ['from', 'to'],
  },
  {
    kind: 'naming',
    label: 'Naming — enforce export naming conventions',
    description: 'Exported symbols in matching files must match a regex pattern.',
    requiredFields: ['path', 'exports'],
  },
  {
    kind: 'ast-pattern',
    label: 'AST Pattern — ban syntactic patterns',
    description: 'Match AST nodes using ast-grep patterns (e.g. "new Function($$$)").',
    requiredFields: ['pattern'],
  },
];

const SCAFFOLD_CONFIG: Record<string, unknown> = {
  $schema: 'https://unpkg.com/code-auditor-mcp/dist/invariant-rules.schema.json',
  rules: [
    {
      id: 'ban-deprecated-lib',
      kind: 'import-ban',
      severity: 'critical',
      message: 'This module is deprecated — prefer the replacement instead.',
      module: 'deprecated-lib',
    },
    {
      id: 'data-layer-no-browser',
      kind: 'module-boundary',
      severity: 'critical',
      message: 'Data access layer must not import from browser-only modules.',
      from: 'src/data/**',
      to: 'src/browser/**',
    },
    {
      id: 'api-routes-naming',
      kind: 'naming',
      severity: 'severe',
      message: 'API route files must export a handler matching the HTTP method.',
      path: 'src/api/**',
      exports: '^(get|post|put|delete|patch)\\b',
    },
    {
      id: 'no-eval',
      kind: 'ast-pattern',
      severity: 'critical',
      pattern: 'eval($$$)',
      message: 'eval() is forbidden in this codebase.',
    },
  ],
};

/**
 * Generate configurations for AI tools
 */
async function generateConfigurations(options: any): Promise<void> {
  const outputDir = resolve(options.output || '.');
  const outputPath = join(outputDir, '.codeauditor.json');
  // One consent spelling across the CLI: `--overwrite`. `--force`/`--yes` are
  // retained as aliases for back-compat.
  const overwrite = Boolean(options.overwrite || options.force || options.yes);

  let config: Record<string, unknown>;

  if (options.interactive) {
    // --- Interactive rule builder ---
    console.log(chalk.cyan('\nBuild your .codeauditor.json interactively.\n'));

    const { addRules } = await inquirer.prompt({
      addRules: {
        type: 'confirm',
        message: 'Would you like to add invariant rules?',
        default: true,
      },
    } as any);

    if (!addRules) {
      console.log(chalk.yellow('No rules selected. Writing empty config.'));
      config = { $schema: SCAFFOLD_CONFIG.$schema, rules: [] };
    } else {
      config = await buildRulesInteractively();
    }

    // Confirm output directory
    if (!overwrite) {
      const { dir } = await inquirer.prompt({
        dir: {
          type: 'input',
          message: 'Output directory:',
          default: outputDir,
        },
      } as any);
      // Re-resolve with the user's choice (they might just hit enter)
      const chosenDir = resolve(dir || outputDir);
      const chosenPath = join(chosenDir, '.codeauditor.json');

      // Check for existing file
      let exists = false;
      try { await fs.access(chosenPath); exists = true; } catch { /* ok */ }
      if (exists) {
        const { overwrite } = await inquirer.prompt({
          overwrite: {
            type: 'confirm',
            message: chalk.yellow(`.codeauditor.json already exists at ${chosenPath}. Overwrite?`),
            default: false,
          },
        } as any);
        if (!overwrite) {
          console.log(chalk.yellow('Operation cancelled.'));
          return;
        }
      }

      await writeConfigFile(chosenPath, config);
    } else {
      await writeConfigFile(outputPath, config);
    }
  } else {
    // --- Non-interactive: scaffold template ---
    let exists = false;
    try { await fs.access(outputPath); exists = true; } catch { /* ok */ }

    if (exists && !overwrite) {
      console.log(chalk.yellow(`.codeauditor.json already exists at ${outputPath}`));
      console.log(chalk.gray('Use --overwrite to replace it, or --interactive to build a custom config.'));
      return;
    }

    if (exists && overwrite) {
      console.log(chalk.yellow('Overwriting existing .codeauditor.json...'));
    }

    config = SCAFFOLD_CONFIG;
    await writeConfigFile(outputPath, config);
  }

  console.log(chalk.blue('\nNext steps:'));
  console.log(chalk.gray('  1. Edit .codeauditor.json to match your codebase conventions'));
  console.log(chalk.gray('  2. Run ') + chalk.cyan('code-audit') + chalk.gray(' to enforce your rules'));
  console.log(chalk.gray('  3. Use ') + chalk.cyan('code-audit changed') + chalk.gray(' in your agent hook (gating rules block on new readings)'));
}

async function promptKindSpecificFields(kind: string, rule: Record<string, unknown>): Promise<void> {
  switch (kind) {
    case 'import-ban': {
      const { module } = await inquirer.prompt({
        module: {
          type: 'input',
          message: 'Banned module specifier (e.g. "lodash" or "@old-lib/*"):',
          validate: (input: string) => input.trim() ? true : 'Module specifier is required',
        },
      } as any);
      rule.module = module;
      const { addExcept } = await inquirer.prompt({
        addExcept: {
          type: 'confirm',
          message: 'Add exception paths (files allowed to import it)?',
          default: false,
        },
      } as any);
      if (addExcept) {
        const { except } = await inquirer.prompt({
          except: {
            type: 'input',
            message: 'Exception globs (comma-separated, e.g. "src/migration/**"):',
          },
        } as any);
        const exceptList = except.split(',').map((s: string) => s.trim()).filter(Boolean);
        if (exceptList.length > 0) rule.except = exceptList;
      }
      break;
    }
    case 'call-constraint': {
      const { callee } = await inquirer.prompt({
        callee: {
          type: 'input',
          message: 'Callee (function name, optionally path-qualified as "path/glob#name"):',
          validate: (input: string) => input.trim() ? true : 'Callee is required',
        },
      } as any);
      rule.callee = callee;
      const { mode } = await inquirer.prompt({
        mode: {
          type: 'list',
          message: 'Restriction mode:',
          choices: [
            { name: 'Allow only specific callers (allowFrom)', value: 'allow' },
            { name: 'Deny specific callers (denyFrom)', value: 'deny' },
          ],
        },
      } as any);
      const { paths } = await inquirer.prompt({
        paths: {
          type: 'input',
          message: `Path globs (comma-separated) for ${mode === 'allow' ? 'allowFrom' : 'denyFrom'}:`,
          validate: (input: string) => input.trim() ? true : 'At least one path glob is required',
        },
      } as any);
      const pathList = paths.split(',').map((s: string) => s.trim()).filter(Boolean);
      if (mode === 'allow') {
        rule.allowFrom = pathList;
      } else {
        rule.denyFrom = pathList;
      }
      break;
    }
    case 'module-boundary': {
      const { from, to } = await inquirer.prompt({
        from: {
          type: 'input',
          message: 'From (path glob for files that must not import):',
          validate: (input: string) => input.trim() ? true : '"from" path glob is required',
        },
        to: {
          type: 'input',
          message: 'To (path glob for files that must not be imported):',
          validate: (input: string) => input.trim() ? true : '"to" path glob is required',
        },
      } as any);
      rule.from = from;
      rule.to = to;
      break;
    }
    case 'naming': {
      const { path, exports: exportPattern } = await inquirer.prompt({
        path: {
          type: 'input',
          message: 'Path (glob for files this rule applies to):',
          validate: (input: string) => input.trim() ? true : 'Path glob is required',
        },
        exports: {
          type: 'input',
          message: 'Exports regex (exported symbols must match, e.g. "^use[A-Z]"):',
          validate: (input: string) => input.trim() ? true : 'Exports regex is required',
        },
      } as any);
      rule.path = path;
      rule.exports = exportPattern;
      break;
    }
    case 'ast-pattern': {
      const { pattern } = await inquirer.prompt({
        pattern: {
          type: 'input',
          message: 'AST pattern (ast-grep syntax, e.g. "new Function($$$)"):',
          validate: (input: string) => input.trim() ? true : 'Pattern is required',
        },
      } as any);
      rule.pattern = pattern;
      const { addLanguage } = await inquirer.prompt({
        addLanguage: {
          type: 'confirm',
          message: 'Restrict to a specific language? (default: typescript)',
          default: false,
        },
      } as any);
      if (addLanguage) {
        const { language } = await inquirer.prompt({
          language: {
            type: 'list',
            message: 'Language:',
            choices: ['typescript', 'javascript', 'go'],
          },
        } as any);
        rule.language = language;
      }
      break;
    }
  }
}

/**
 * Interactive rule builder — walks the user through adding rules one at a time.
 */
async function buildRulesInteractively(): Promise<Record<string, unknown>> {
  const rules: Record<string, unknown>[] = [];
  let addMore = true;

  while (addMore) {
    console.log(chalk.gray(`\n── Rule ${rules.length + 1} ──`));

    // Select rule kind
    const { kind } = await inquirer.prompt({
      kind: {
        type: 'list',
        message: 'Select rule kind:',
        choices: RULE_KINDS.map((k) => ({
          name: k.label,
          value: k.kind,
        })),
        pageSize: 10,
      },
    } as any);

    const kindInfo = RULE_KINDS.find((k) => k.kind === kind)!;
    console.log(chalk.dim(kindInfo.description));

    // Common fields
    const common = await inquirer.prompt({
      id: {
        type: 'input',
        message: 'Rule ID (unique kebab-case identifier):',
        validate: (input: string) => {
          if (!input.trim()) return 'Rule ID is required';
          if (!/^[a-z][a-z0-9-]*$/.test(input)) return 'Use kebab-case (lowercase, digits, hyphens)';
          return true;
        },
      },
      severity: {
        type: 'list',
        message: 'Severity:',
        choices: [
          { name: chalk.red('Critical — exploitable or broken now'), value: 'critical' },
          { name: chalk.yellow('Severe — wrong, and it will surface'), value: 'severe' },
          { name: chalk.blue('High — correct but off-convention'), value: 'high' },
        ],
        default: 'high',
      },
      message: {
        type: 'input',
        message: 'Violation message (shown when rule is broken):',
        validate: (input: string) => input.trim() ? true : 'Message is required',
      },
    } as any);

    const rule: Record<string, unknown> = {
      id: common.id,
      kind,
      severity: common.severity,
      message: common.message,
    };

    // Kind-specific fields
    await promptKindSpecificFields(kind, rule);
    rules.push(rule);
    console.log(chalk.green(`  ✓ Added rule "${rule.id}" [${rule.kind}]`));

    const { cont } = await inquirer.prompt({
      cont: {
        type: 'confirm',
        message: 'Add another rule?',
        default: true,
      },
    } as any);
    addMore = cont;
  }

  return {
    $schema: 'https://unpkg.com/code-auditor-mcp/dist/invariant-rules.schema.json',
    rules,
  };
}

async function writeConfigFile(outputPath: string, config: Record<string, unknown>): Promise<void> {
  await fs.mkdir(dirname(outputPath), { recursive: true });
  await fs.writeFile(outputPath, JSON.stringify(config, null, 2) + '\n');
  console.log(chalk.green(`\n✓ Written .codeauditor.json to ${outputPath}`));
}

/**
 * Generate code map for a project
 */
async function generateCodeMap(options: any): Promise<void> {
  const projectPath = resolve(options.path);
  
  console.log(chalk.gray(`Project path: ${projectPath}`));
  console.log(chalk.gray('Generating code map...'));
  console.log('');

  try {
    // Create code map generator
    const mapGenerator = new CodeMapGenerator();

    // Parse CLI options into CodeMapOptions format
    const mapOptions = {
      includeComplexity: options.complexity,
      includeDocumentation: options.documentation,
      includeDependencies: options.dependencies,
      includeUsage: options.includeUsage || false,
      groupByDirectory: options.groupByDirectory,
      maxDepth: parseInt(options.maxDepth) || 10,
      showUnusedImports: options.unusedImports,
      minComplexity: parseInt(options.minComplexity) || 7,
    };

    console.log(chalk.gray('Options:'));
    console.log(chalk.gray(`  • Include complexity: ${mapOptions.includeComplexity}`));
    console.log(chalk.gray(`  • Include documentation: ${mapOptions.includeDocumentation}`));
    console.log(chalk.gray(`  • Include dependencies: ${mapOptions.includeDependencies}`));
    console.log(chalk.gray(`  • Include usage info: ${mapOptions.includeUsage}`));
    console.log(chalk.gray(`  • Group by directory: ${mapOptions.groupByDirectory}`));
    console.log(chalk.gray(`  • Max files per directory: ${mapOptions.maxDepth}`));
    console.log('');

    // Generate the code map
    console.log(chalk.gray('Reading indexed functions...'));
    const codeMap = await mapGenerator.generateCodeMap(projectPath, mapOptions);

    // Generate documentation metrics if requested
    let documentation: { coverageScore: number } | undefined = undefined;
    if (mapOptions.includeDocumentation) {
      try {
        console.log(chalk.gray('Analyzing documentation quality...'));
        // For CLI usage, we'll skip documentation analysis since we don't have files from audit
        // Documentation analysis works best when integrated with the audit process
        console.log(chalk.gray('  (Documentation analysis skipped in standalone mode)'));
      } catch (docError) {
        console.log(chalk.yellow('Warning: Failed to analyze documentation:'), docError);
      }
    }

    // Add documentation metrics to the code map
    const completeCodeMap = {
      ...codeMap,
      documentation
    };

    // Format as terminal-friendly text
    console.log(chalk.gray('Formatting output...'));
    const textOutput = mapGenerator.formatAsText(completeCodeMap, mapOptions);

    // Output results
    if (options.output) {
      // Save to file. Refuse to clobber an existing file unless --overwrite is
      // passed — same guard as the report writer, so `map -o` cannot silently
      // destroy a file the developer did not consent to replacing.
      const outPath = resolve(options.output);
      let exists = false;
      try { await fs.access(outPath); exists = true; } catch { /* ok */ }
      if (exists && !options.overwrite) {
        console.error(
          chalk.red(`Refusing to overwrite existing file ${outPath} — pass --overwrite to replace it.`)
        );
        process.exit(1);
      }
      await fs.writeFile(outPath, textOutput);
      console.log(chalk.green(`✓ Code map saved to: ${outPath}`));
      
      // Show summary
      console.log('');
      console.log(chalk.blue('Summary:'));
      console.log(chalk.gray(`  • Files analyzed: ${codeMap.stats.totalFiles}`));
      console.log(chalk.gray(`  • Functions found: ${codeMap.stats.totalFunctions}`));
      console.log(chalk.gray(`  • Components found: ${codeMap.stats.totalComponents}`));
      if (documentation) {
        const docMetrics = documentation as { coverageScore: number };
        console.log(chalk.gray(`  • Documentation coverage: ${docMetrics.coverageScore}%`));
      }
    } else {
      // Display to console
      console.log(textOutput);
    }

  } catch (error) {
    if (error instanceof Error && error.message.includes('No functions found')) {
      console.log(chalk.yellow('No indexed functions found for this project.'));
      console.log('');
      console.log(chalk.gray('To index functions, run an audit first:'));
      console.log(chalk.blue('  code-auditor audit --path ') + chalk.gray(projectPath));
      console.log('');
      console.log(chalk.gray('Or use the MCP server with the audit tool to automatically index functions.'));
    } else {
      throw error;
    }
  }
}

/**
 * Run a search query against the code index.
 */
async function runSearch(query: string, options: Record<string, any>): Promise<void> {
  const limit = parseInt(options.limit || '20', 10);
  // Same resolution as `audit --path`: the index is keyed by the project root
  // discovered from the named path (or cwd), under whichever data dir is set.
  const db = CodeIndexDB.getInstance(undefined, resolve(options.path || process.cwd()));
  await db.initialize();

  // --definition: look up a specific symbol
  if (options.definition) {
    const func = await db.functionIndex.findDefinition(query);
    if (!func) {
      console.log(chalk.yellow(`No definition found for "${query}"`));
      return;
    }
    if (options.json) {
      process.stdout.write(JSON.stringify(func, null, 2) + '\n');
    } else {
      console.log(chalk.blue(`\nDefinition: ${func.name}`));
      console.log(chalk.gray('──────────────────────────────────────────'));
      console.log(`${chalk.bold('File:')} ${func.filePath}${func.lineNumber ? `:${func.lineNumber}` : ''}`);
      if (func.purpose) {
        console.log(`${chalk.bold('Purpose:')} ${func.purpose}`);
      }
      if (func.language) {
        console.log(`${chalk.bold('Language:')} ${func.language}`);
      }
      if (func.dependencies?.length) {
        console.log(`${chalk.bold('Dependencies:')} ${func.dependencies.join(', ')}`);
      }
      if (func.jsDoc) {
        console.log(`${chalk.bold('JSDoc:')} ${func.jsDoc}`);
      }
    }
    return;
  }

  // Full search: parse the query, build SearchOptions, run search
  const parsed = queryParser.parse(query);
  const searchOptions: SearchOptions = {
    query,
    parsedQuery: parsed,
    limit,
    offset: 0,
    searchStrategy: parsed.fuzzy ? 'fuzzy' : 'exact',
  };

  // Apply --language filter
  if (options.language) {
    if (!searchOptions.filters) {
      searchOptions.filters = {};
    }
    searchOptions.filters.language = options.language;
  }

  const result = await db.search.searchFunctions(searchOptions);

  if (options.json) {
    process.stdout.write(JSON.stringify({
      query,
      totalCount: result.totalCount,
      executionTime: result.executionTime,
      functions: result.functions,
    }, null, 2) + '\n');
  } else {
    console.log(chalk.blue(`\nSearch: "${query}"`));
    console.log(chalk.gray('──────────────────────────────────────────'));
    console.log(chalk.gray(`Found ${result.totalCount} result${result.totalCount !== 1 ? 's' : ''} in ${result.executionTime}ms`));
    console.log('');

    if (result.functions.length === 0) {
      console.log(chalk.yellow('No results found.'));
      console.log(chalk.gray('Tip: Run an audit first if the index is empty: code-audit audit'));
    } else {
      for (const func of result.functions) {
        const lang = func.language ? chalk.dim(` [${func.language}]`) : '';
        const lineInfo = func.lineNumber ? chalk.dim(`:${func.lineNumber}`) : '';
        console.log(
          `${chalk.bold(func.name)}${lang} — ${chalk.green(func.filePath)}${lineInfo}`
        );
        if (func.purpose) {
          console.log(chalk.dim(`  ${func.purpose}`));
        }
        // Show score for relevance-sorted results
        if (func.score) {
          console.log(chalk.dim(`  score: ${func.score.toFixed(2)}`));
        }
        console.log('');
      }
    }
  }
}