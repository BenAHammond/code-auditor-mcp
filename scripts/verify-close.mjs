#!/usr/bin/env node
/**
 * verify-close.mjs — the `verify:close` release gate, run-all.
 *
 * The old chain was a single `&&` conjunction in package.json:
 *
 *   verify:disk-space && verify:types && verify:dist-fresh && test && …
 *
 * A `&&` chain short-circuits: the first gate to exit non-zero aborts the run
 * and every gate *after* it is silently skipped. That is the recurring
 * "a gate passes by not running" failure this project already documents
 * (CHANGELOG: the broken-compiler-that-sat-green and the stale-`missing-org-filter`
 * false clean). It bit here concretely: `verify:dist-fresh` has failed since
 * Spec 69 R1/R2 (dist stale), so the `&&` chain short-circuited at `dist-fresh`
 * and the later gates that consume the compiled CLI — `verify:dist`,
 * `verify:self`, `verify:daemon-smoke` — were never reached in that window. No
 * drift was masked or concealed: the run aborted before it got that far.
 *
 * This runner fixes the *shape*, not the instance: it runs every gate, records
 * every outcome, and reports the full set, so no gate is ever skipped by an
 * earlier failure — under any condition. A stale `dist/cli.js` fails the chain
 * through `verify:dist-fresh`'s own exit 1, but it does not skip the gates that
 * follow it: every gate still runs and every result is still reported, so a
 * downstream failure is surfaced alongside the stale-dist failure instead of
 * being concealed behind a skip. The summary line names every FAIL/CRASH, and
 * the stale-dist failure is loud in the report rather than silently aborting it.
 *
 * Exit code: 0 iff every gate ran and exited 0; 1 otherwise (any FAIL or CRASH).
 *
 * Usage (from app/):
 *   node scripts/verify-close.mjs
 */

import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { checkMcpRegistry } from './check-mcp-registry.mjs';

/**
 * The ordered gate list. `verify:gate-budget` asserts a deterministic-work count
 * (receiver resolutions — see src/config/defaults.ts), not CPU time, so it no longer
 * needs the idle placement the old CPU-time budget required; it stays early out
 * of habit and because it is cheap. The wall/CPU *time* measurement that used to
 * be the budget now lives in bench/gate-timing.mjs (a measurement, not a gate).
 */
export const GATES = [
  'verify:disk-space',
  'verify:node-types',
  'verify:dist-fresh',
  'verify:hook-log-path',
  'verify:version-fresh',
  'verify:gate-budget',
  'verify:types',
  'test',
  'test:integration',
  // Every rule's samples with its input sent through JSON: the rules read data
  // only, so a port of them to another language receives the same input.
  'verify:rule-boundary',
  'bench',
  'verify:recall-value-drift',
  'verify:extraction-completeness',
  'verify:recall-cases',
  'verify:known-answers',
  'verify:go-tables',
  'verify:clean-install',
  'verify:dist',
  'verify:self',
  'verify:daemon-smoke',
  // WASM abort recovery, forced against the built dist in real Node ESM
  // (vitest cannot run it: it rewrites import.meta.resolve away).
  'verify:abort-recovery',
];

/** Run one gate via `npm run <name>`, streaming its output, returning its status. */
function runGateViaNpm(name) {
  const res = spawnSync('npm', ['run', name], {
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  // A spawn error (signal, ENOENT) yields status === null.
  return res.status;
}

/**
 * Aggregate a completed result list into a verdict. Every gate has run (there is
 * no skip path), so the verdict is pass iff every status is 0:
 *
 *   - `pass` — every gate ran and exited 0 (no fail, no crash).
 *   - `fail` — at least one gate failed or crashed.
 *
 * `failed` deliberately excludes `status === null` so a crash is not
 * double-counted in the summary line.
 *
 * @param {{name: string, status: number | null}[]} results
 * @returns {{failed: [], crashed: [], passed: [], verdict: 'pass' | 'fail'}}
 */
export function summarizeResults(results) {
  const failed = results.filter((r) => r.status !== null && r.status !== 0);
  const crashed = results.filter((r) => r.status === null);
  const passed = results.filter((r) => r.status === 0);
  const verdict = failed.length === 0 && crashed.length === 0 ? 'pass' : 'fail';
  return { failed, crashed, passed, verdict };
}

/**
 * Resolve the gate list for this run, returning `{ gates, omitted }` where
 * `omitted` is the number of `GATES` not in this run.
 *
 * The release path always runs `GATES` in full — a stale `dist/cli.js` fails the
 * chain through `verify:dist-fresh`'s own exit 1, but no gate is ever skipped,
 * and `omitted` is 0.
 *
 * `VERIFY_CLOSE_GATES` (a comma-separated list, e.g. `verify:dist-fresh`) narrows
 * the list for the liveness tests in `gate-liveness.test.ts` that prove a stale
 * dist *fails* the chain without paying the full run. It is a test seam,
 * never a skip vector: it names real gates, throws on any unknown name (so it can
 * never silently drop a gate), and is unset in every release/CI path. A subset run
 * is *loud* about being a subset — the summary and verdict name the omitted count
 * and never print the release banner, so a subset can never read as a full pass.
 *
 * @param env The environment to read `VERIFY_CLOSE_GATES` from.
 * @returns The gates to run and how many of GATES were left out.
 */
export function resolveGates(env = process.env) {
  const override = env.VERIFY_CLOSE_GATES;
  if (!override) return { gates: GATES, omitted: 0 };
  const wanted = override
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const known = new Set(GATES);
  const unknown = wanted.filter((g) => !known.has(g));
  if (unknown.length > 0) {
    throw new Error(`VERIFY_CLOSE_GATES names unknown gates: ${unknown.join(', ')}`);
  }
  return { gates: wanted, omitted: GATES.length - wanted.length };
}

/**
 * Run the gates and report. Every effect is injectable so the liveness tests run
 * this in their own process:
 *   - `runGate(name)` → exit status (`null` = crash); default `npm run <name>`.
 *   - `log` / `error` → stdout / stderr lines; default console.
 *   - `checkRegistry` → the advisory; default the MCP-registry check.
 * @returns {Promise<0 | 1>} the exit code.
 */
export async function runVerifyClose({
  env = process.env,
  runGate = runGateViaNpm,
  log = (line) => console.log(line),
  error = (line) => console.error(line),
  checkRegistry = () => checkMcpRegistry(path.join(path.dirname(fileURLToPath(import.meta.url)), '..')),
} = {}) {
  const { gates, omitted } = resolveGates(env);
  const subset = omitted > 0;
  const results = [];
  for (const name of gates) {
    log(`\n═══ ${name} ═══`);
    results.push({ name, status: runGate(name) });
  }

  const { failed, crashed, verdict } = summarizeResults(results);

  log('\n════════════════════════════════════════════');
  if (subset) {
    log(
      `verify:close — SUBSET run: ${gates.length} of ${GATES.length} gates ` +
        `(${omitted} omitted via VERIFY_CLOSE_GATES) — test seam, not a release check`,
    );
  } else {
    log('verify:close — full run summary (run-all, no skips)');
  }
  for (const r of results) {
    const mark = r.status === null ? 'CRASH' : r.status === 0 ? 'PASS' : 'FAIL';
    log(`  ${mark.padEnd(16)} ${r.name}`);
  }
  log('════════════════════════════════════════════');

  // Advisory, never a gate: the registry entry is updated by hand after npm
  // publishes, so being behind here is expected until then and never fails the run.
  if (!subset) {
    const advisory = await checkRegistry();
    log(`advisory: ${advisory.level === 'warn' ? '⚠ ' : ''}${advisory.message}`);
  }

  if (verdict === 'fail') {
    const omittedNote = subset ? `; ${omitted} of ${GATES.length} gates omitted` : '';
    error(
      `verify:close FAILED${subset ? ' (subset)' : ''} — ${failed.length} failed, ${crashed.length} crashed${omittedNote}.`,
    );
    return 1;
  }

  if (subset) {
    log(`verify:close PASSED (subset) — ${gates.length} of ${GATES.length} gates ran and passed; ${omitted} omitted.`);
  } else {
    log('verify:close PASSED — every gate ran and passed.');
  }
  return 0;
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/'))) {
  process.exit(await runVerifyClose());
}
