/**
 * Spec 38 R3 — gate work budget, re-expressed over deterministic work (Directive J).
 *
 * The blocking gate (`code-audit changed`) used to be budgeted in CPU time
 * (`auditCpuMs` < 900 ms). CPU time is load-dependent: a co-tenant-heavy machine
 * inflates the figure without touching the rule, so the gate jittered under
 * verify:close's own sustained load and needed an "idle placement" workaround.
 * Directive J re-expresses the budget over a deterministic quantity instead —
 * the number of distinct receiver resolutions the phase pipeline performed
 * (`receiverResolutions`, the `handleVerdictCache` size after the pass). A fixed
 * file folds `identifyHandle` a fixed number of times regardless of machine
 * load, so a regression that re-derives provenance or widens the candidate set
 * moves this count deterministically, where CPU time only jittered.
 *
 * This script runs the real diff-scoped `changed` command against the
 * representative gating file and asserts the reported work count stays under
 * the budget. The budget is NOT re-declared here — it is read from the CLI's
 * `gate work: … (budget N)` line, so `src/config/defaults.ts` (via the CLI) is the
 * single source and this verifier can never drift from it.
 *
 * The time measurement (wall-clock + CPU) did not vanish — it moved to
 * `bench/gate-timing.mjs` (measurement, not a gate assertion). This script still
 * prints the times if the CLI emits them, for the human reading the gate log,
 * but it never asserts on them.
 *
 * Usage (from app/):
 *   npm run build && npm run verify:gate-budget
 *
 * Exit code: 0 iff the reported work is above zero and under budget; 1 otherwise.
 *
 * `parseGateOutput()` / `evaluateGateBudget()` are exported so the liveness test
 * can drive the decision from a CLI run in its own process.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The representative gating file the budget is measured on: the code index's
 * storage module, whose database receivers are the work the budget counts.
 * bench/gate-timing.mjs times the same file.
 */
export const REPRESENTATIVE_FILE = 'src/codeIndexDB.ts';

/**
 * Parse the CLI's stderr for the work/budget line and the advisory timings.
 * @param {string} stderr
 */
export function parseGateOutput(stderr) {
  const workMatch = stderr.match(/gate work:\s*(\d+)\s+receiver resolutions\s*\(budget\s*(\d+)\)/);
  const wallMatch = stderr.match(/gate wall-clock:\s*([\d.]+)\s*ms/);
  const cpuMatch = stderr.match(/gate cpu-time:\s*([\d.]+)\s*ms/);
  return {
    work: workMatch ? parseInt(workMatch[1], 10) : null,
    budget: workMatch ? parseInt(workMatch[2], 10) : null,
    wallMs: wallMatch ? parseFloat(wallMatch[1]) : null,
    cpuMs: cpuMatch ? parseFloat(cpuMatch[1]) : null,
    stderr,
    error: null,
  };
}

/**
 * Decide the gate from a parsed run.
 * @param {ReturnType<typeof parseGateOutput> | { error: string }} run
 * @returns {{ code: 0 | 1, stdout: string[], stderr: string[] }}
 */
export function evaluateGateBudget(run) {
  const stdout = [];
  const stderr = [];
  if (run.error) {
    stderr.push(`verify:gate-budget: failed to launch CLI: ${run.error}`);
    return { code: 1, stdout, stderr };
  }
  if (run.work === null || run.budget === null) {
    stderr.push('verify:gate-budget: could not parse "gate work: … (budget N)" from CLI output.');
    stderr.push('--- captured stderr ---');
    stderr.push(run.stderr);
    return { code: 1, stdout, stderr };
  }
  stdout.push(
    `gate work: ${run.work} receiver resolutions (budget ${run.budget})` +
      (run.wallMs !== null ? `, wall-clock: ${run.wallMs.toFixed(1)} ms` : '') +
      (run.cpuMs !== null ? `, cpu-time: ${run.cpuMs.toFixed(1)} ms` : ''),
  );
  if (!Number.isInteger(run.work) || !Number.isInteger(run.budget)) {
    stderr.push('verify:gate-budget: unparseable gate work count or budget.');
    return { code: 1, stdout, stderr };
  }
  if (run.work === 0) {
    stderr.push(
      `FAIL: gate work is 0 receiver resolutions on ${REPRESENTATIVE_FILE}: the run measured nothing. ` +
        'The file no longer exists, is excluded from the audit, or no longer resolves a receiver; ' +
        'point REPRESENTATIVE_FILE at a file that does and re-measure the budget.',
    );
    return { code: 1, stdout, stderr };
  }
  if (run.work >= run.budget) {
    stderr.push(
      `FAIL: gate work ${run.work} receiver resolutions is at or over budget ${run.budget}. ` +
        'Do not quietly widen the budget — see src/config/defaults.ts.',
    );
    return { code: 1, stdout, stderr };
  }
  stdout.push(`PASS: gate work ${run.work} receiver resolutions is under budget ${run.budget}.`);
  return { code: 0, stdout, stderr };
}

/** Run the compiled CLI's `changed` on the representative file. */
function runGate(cli) {
  // The `changed` command runs the real audit path, whose K10 cache GC would reap
  // superseded pinned-CLI copies and abandoned project indexes from the fallback
  // OS cache. Point XDG_CACHE_HOME at a throwaway dir so this gate never touches
  // the operator's real cache.
  const cacheDir = mkdtempSync(join(tmpdir(), 'ca-gate-budget-cache-'));
  const result = spawnSync('node', [cli, 'changed', REPRESENTATIVE_FILE, '--json'], {
    encoding: 'utf-8',
    env: { ...process.env, CODE_AUDITOR_RULE_TIMING: '1', XDG_CACHE_HOME: cacheDir },
  });
  rmSync(cacheDir, { recursive: true, force: true });
  if (result.error) return { error: result.error.message };
  return parseGateOutput(result.stderr ?? '');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const CLI = resolve(process.cwd(), 'dist/cli.js');
  if (!existsSync(CLI)) {
    console.error('verify:gate-budget: dist/cli.js not found — run `npm run build` first.');
    process.exit(1);
  }
  if (!existsSync(resolve(process.cwd(), REPRESENTATIVE_FILE))) {
    console.error(`verify:gate-budget: the representative file ${REPRESENTATIVE_FILE} does not exist; point REPRESENTATIVE_FILE at a file that does.`);
    process.exit(1);
  }
  const { code, stdout, stderr } = evaluateGateBudget(runGate(CLI));
  for (const line of stdout) console.log(line);
  for (const line of stderr) console.error(line);
  process.exit(code);
}
