/**
 * Measure per-analyzer / per-rule advisory finding counts for one corpus, read-only.
 *
 * Spec 44 item 6 — re-pin the corpus baselines after the rule rework. This
 * script is the measurement half: it runs the full audit against one project
 * and prints per-analyzer totals plus a per-rule breakdown, so the post-rework
 * counts can be diffed against the pre-rework committed baselines and every
 * delta attributed to a named cause.
 *
 * Usage:
 *   cd /Users/ben/playground/code-auditor/app
 *   CODE_AUDITOR_DATA_DIR=/tmp/code-auditor-corpus \
 *     npx tsx scripts/measure-corpus-counts.ts /path/to/corpus
 *
 * Writes nothing into the target project. The index DB and ledger go to
 * CODE_AUDITOR_DATA_DIR (elsewhere), and no report file is emitted — only
 * stdout. The target is read as read-only reference.
 *
 * The scratch dir in CODE_AUDITOR_DATA_DIR is deleted on exit when it resolves
 * under a temp location (/tmp, /private/tmp, /var/tmp, os.tmpdir()) — repeated
 * measurement runs used to accumulate GBs of index/ledger scratch in
 * `/tmp/ca-corpus-*` and fill the disk (see spec-46 *Disk hygiene* note). A
 * non-temp data dir is a real project index and is never touched.
 */
import { initializeLanguages } from '../src/languages/index.js';
import { initParsers } from '../src/languages/tree-sitter/parser.js';
import { runAudit } from '../src/auditRunner.js';
import type { Violation } from '../src/types.js';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { assertCorpusPinned } from './corpus-pins.js';

const projectRoot = process.argv[2];
if (!projectRoot) {
  console.error('usage: measure-corpus-counts.ts <projectRoot>');
  process.exit(2);
}

/**
 * Delete the measurement scratch dir after a run. Only ever deletes a directory
 * under a temp location — the `CODE_AUDITOR_DATA_DIR` the usage block points at.
 * A non-temp data dir is a real project index and is left untouched.
 */
function cleanupScratch(): void {
  const dir = process.env.CODE_AUDITOR_DATA_DIR?.trim();
  if (!dir) return; // unset → shared default (node_modules/.cache); never delete.
  const resolved = path.resolve(dir);
  const tempRoots = [path.resolve(os.tmpdir()), '/tmp', '/private/tmp', '/var/tmp'];
  const isScratch = tempRoots.some(
    (root) => resolved === root || resolved.startsWith(root + path.sep),
  );
  if (!isScratch) return;
  try {
    fs.rmSync(resolved, { recursive: true, force: true });
    console.error(`[measure] cleaned scratch dir ${resolved}`);
  } catch {
    // Best-effort: a lingering scratch dir is an annoyance, not a failure.
  }
}

async function main() {
  initializeLanguages();
  await initParsers();

  // Corpus-integrity gate (Spec 70 item 2 — pin content, not HEAD). A dirty or
  // drifted corpus fails here BEFORE the audit, rather than emitting a count
  // measured against an unreproducible tree.
  assertCorpusPinned(projectRoot);

  // Route through the same dispatcher the CLI uses: projects containing `.go`
  // files go to the Go phase rules (which emit the reimplemented liskov /
  // error-handling / goroutines categories), everything else to the TS pipeline.
  const result = await runAudit({ projectRoot } as any);

  const all: Violation[] = Object.values(result.analyzerResults as Record<string, any>).flatMap(
    (r: any) => r.violations ?? [],
  );
  const advisory = all.filter((v) => v.analyzer !== 'invariants');

  const byAnalyzer = new Map<string, number>();
  const byRule = new Map<string, number>();
  for (const v of advisory) {
    byAnalyzer.set(v.analyzer, (byAnalyzer.get(v.analyzer) ?? 0) + 1);
    // `rule` is the single source of truth for rule identity (TS and Go alike).
    const rule = `${v.analyzer}::${(v as any).rule}`;
    byRule.set(rule, (byRule.get(rule) ?? 0) + 1);
  }

  const sortedAnalyzers = [...byAnalyzer.entries()].sort((a, b) => b[1] - a[1]);
  const sortedRules = [...byRule.entries()].sort((a, b) => b[1] - a[1]);

  console.log(`\n=== CORPUS: ${projectRoot} ===`);
  const filesAnalyzed = (result as any).metadata?.filesAnalyzed;
  console.log(`files analyzed: ${filesAnalyzed ?? 'n/a'}`);
  console.log(`advisory findings: ${advisory.length}`);
  console.log('\n--- per-analyzer ---');
  for (const [name, count] of sortedAnalyzers) console.log(`${name}: ${count}`);
  console.log('\n--- per-rule (analyzer::rule) ---');
  for (const [rule, count] of sortedRules) console.log(`${rule}: ${count}`);

  // Coverage diagnostics (Spec 58 follow-up) — the analyzer's visibility-ended
  // channel, not findings. `unresolved-query` / `unresolved-dynamic-import` carry
  // file + line; `not-run` and zero-files entries are excluded from this count.
  const diagnostics = ((result as any).metadata?.diagnostics ?? []) as Array<{
    kind?: string;
  }>;
  const byDiagnosticKind = new Map<string, number>();
  for (const d of diagnostics) {
    if (!d.kind || d.kind === 'not-run') continue;
    byDiagnosticKind.set(d.kind, (byDiagnosticKind.get(d.kind) ?? 0) + 1);
  }
  // MEASURE_FINDINGS_OUT=<file> writes every advisory finding (rule, file, line)
  // as JSON lines, so a per-rule delta can be adjudicated site by site.
  const findingsOut = process.env.MEASURE_FINDINGS_OUT;
  if (findingsOut) {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(findingsOut, advisory.map((v: any) => JSON.stringify({ rule: v.rule, file: v.file, line: v.line })).join('\n') + '\n');
  }
  // MEASURE_DIAGNOSTICS_OUT=<file> writes every diagnostic (kind, file, line,
  // detail) as JSON lines, so a count delta can be diffed site by site.
  const diagnosticsOut = process.env.MEASURE_DIAGNOSTICS_OUT;
  if (diagnosticsOut) {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(diagnosticsOut, diagnostics.map((d) => JSON.stringify(d)).join('\n') + '\n');
  }
  if (byDiagnosticKind.size > 0) {
    const sortedKinds = [...byDiagnosticKind.entries()].sort((a, b) => b[1] - a[1]);
    console.log('\n--- coverage diagnostics (kind) ---');
    for (const [kind, count] of sortedKinds) console.log(`${kind}: ${count}`);
  }
}

main()
  .catch((err) => {
    console.error('FATAL:', err);
    process.exitCode = 1;
  })
  .finally(() => cleanupScratch());
