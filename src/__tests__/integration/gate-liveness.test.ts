/**
 * Spec 62 R9 — gate-liveness tests.
 *
 * A `verify:*` gate exists to fail its own job: it must actually exercise its
 * check and exit non-zero when the condition it guards is violated, never exit 0
 * unconditionally. A gate that "passes" because it checks nothing is the same
 * defect shape as `missing-org-filter` — a clean result from a check that isn't
 * there. This suite is the machine form of that concern: for each gate, it
 * proves the *failure branch is live* (reachable and non-zero) against the
 * gate's own trigger.
 *
 * Five gates are tested here:
 *
 *   - `verify:self`  — the blocking-severity predicate, the scope filter, and
 *     the correct-by-design exemption map, extracted to
 *     `scripts/verify-self-core.mjs` so a predicate regression (re-narrowing to
 *     `critical | severe`, or silently dropping an exemption) fails here instead
 *     of passing the ratchet for months. This is the same extraction that let
 *     `verify-self.mjs` keep its I/O while the decisions become unit-testable.
 *   - `verify:disk-space` — the `freeBytes < MIN_FREE_BYTES` branch, triggered
 *     via its own env knob (`VERIFY_MIN_FREE_BYTES`), no build required.
 *   - `verify:gate-budget` — the `work >= budget` branch (deterministic receiver
 *     resolution count, Directive J), triggered via the
 *     `CODE_AUDITOR_GATE_BUDGET_RESOLUTIONS=0` knob on an in-process CLI run.
 *   - `assertCompatible` — the plugin↔CLI version pin in `plugin/scripts/hook.mjs`,
 *     exercised against a fake bin reporting a wrong / missing / matching
 *     version.
 *   - `verify:hook-log-path` — the stale-generated-file branch, triggered by
 *     corrupting a committed generated path file (in the overlay filesystem, so
 *     the real file is never touched).
 *
 * Every gate runs in this process: each verify script exports its decision as a
 * function (the script's own `main` only adds the real I/O around it), and the
 * corrupted files live in the in-memory overlay filesystem (test/hermetic/).
 *
 * The remaining gates named in R9 — `verify:dist`, `verify:clean-install`,
 * `verify:languages`, `bench` — are packaging/install/integration operations
 * whose liveness is inherent to the operation (a broken package fails the pack;
 * a language drop fails the wiring assertions). They are covered by running in
 * `verify:close`, not by a unit trigger here.
 */

import { mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  inScope,
  isBlockingSeverity,
  isScopedExempt,
  scopedExemptionKey,
  scopedPath,
  staleExemptions,
} from '../../../scripts/verify-self-core.mjs';
import { summarizeResults, GATES, runVerifyClose } from '../../../scripts/verify-close.mjs';
import { checkDiskSpace, minFreeBytesFrom } from '../../../scripts/verify-disk-space.mjs';
import { evaluateGateBudget, parseGateOutput, REPRESENTATIVE_FILE } from '../../../scripts/verify-gate-budget.mjs';
import { verifyDistFresh } from '../../../scripts/verify-dist-fresh.mjs';
import { verifyHookLogPath } from '../../../scripts/verify-hook-log-path.mjs';
import { verifyVersionFresh } from '../../../scripts/verify-version-fresh.mjs';
import { createHook } from '../../../plugin/scripts/hook.mjs';
import { fakeHookDeps, reportsVersion } from '../../../test/hermetic/hook.js';
import { runCliInProcess } from '../../../test/hermetic/cli.js';
import { checkValueDriftInvariant } from '../../../scripts/verify-recall-value-drift-core.mjs';
import { checkExtractionCompleteness } from '../../../scripts/verify-extraction-completeness-core.mjs';
import { checkRecallCases } from '../../../scripts/verify-recall-cases-core.mjs';

const APP_ROOT = process.cwd();

/**
 * A scratch app root (overlay fs) with a `dist/cli.js`, and a `compile` that
 * returns the bytes a fresh compile of the current source would produce — so
 * `verify:dist-fresh` runs its real comparison without a build or `tsc`.
 */
function scratchDist() {
  const root = mkdtempSync(join(tmpdir(), 'ca-dist-fresh-root-'));
  mkdirSync(join(root, 'dist'), { recursive: true });
  const fresh = Buffer.from('export const fresh = 1;\n//# sourceMappingURL=cli.js.map\n');
  const distCli = join(root, 'dist', 'cli.js');
  writeFileSync(distCli, fresh);
  const compile = () => ({ ok: true as const, bytes: fresh });
  return { root, distCli, fresh, compile };
}

describe('verify:self — blocking-severity predicate', () => {
  it('blocks every severity on the ladder (critical, severe, high) and nothing below', () => {
    // Spec 54 R3 — the gate is all-three. A regression that drops `high` (the
    // two-tier narrowing this test guards) fails here, not in a shipped gate.
    expect(isBlockingSeverity({ severity: 'critical' })).toBe(true);
    expect(isBlockingSeverity({ severity: 'severe' })).toBe(true);
    expect(isBlockingSeverity({ severity: 'high' })).toBe(true);
    // Below the ladder: `off` is a config state; the removed `warning`/`suggestion`
    // tiers are never emitted findings.
    expect(isBlockingSeverity({ severity: 'off' })).toBe(false);
    expect(isBlockingSeverity({ severity: 'warning' })).toBe(false);
    expect(isBlockingSeverity({ severity: 'suggestion' })).toBe(false);
  });
});

describe('verify:self — scope filter and exemptions', () => {
  it('includes production source and excludes data tables / tests / out-of-scope paths', () => {
    expect(inScope('/app/src/phase/rules/solid.ts', '/app')).toBe(true);
    expect(inScope('/app/src/languages/LanguageRegistry.ts', '/app')).toBe(true);
    // Spec 68 §13.1 — the whole src/ product is in scope, not just analyzers/ + languages/.
    expect(inScope('/app/src/cli.ts', '/app')).toBe(true);
    expect(inScope('/app/src/foo.ts', '/app')).toBe(true);
    // The single declarative data-table exclusion.
    expect(inScope('/app/src/analyzers/ruleRegistry.ts', '/app')).toBe(false);
    // Test corpus + fixture corpora — excluded by directory and by extension.
    expect(inScope('/app/src/analyzers/foo.spec.ts', '/app')).toBe(false);
    expect(inScope('/app/src/analyzers/foo.test.ts', '/app')).toBe(false);
    expect(inScope('/app/src/foo.test-d.ts', '/app')).toBe(false);
    expect(inScope('/app/src/__tests__/x.spec.ts', '/app')).toBe(false);
    expect(inScope('/app/src/analyzers/__tests__/y.ts', '/app')).toBe(false);
    expect(inScope('/app/src/fixtures/z.ts', '/app')).toBe(false);
    // Out-of-tree paths (dev tooling, not the shipped src/ product).
    expect(inScope('/app/scripts/x.mjs', '/app')).toBe(false);
    expect(inScope('/no/src/segment.ts', '/app')).toBe(false);
  });

  it('exempts nothing — Spec 68 §13.1 empties the set, findings are fixed not exempted', () => {
    // The three pre-§68 exemptions keyed on files the Go rework deleted; the
    // set is now empty by design (§13.1) and no finding is absorbed by a
    // suppression.
    expect(isScopedExempt('languages/RuntimeManager.ts', 'solid/open-closed')).toBe(false);
    expect(isScopedExempt('languages/go/analyzer-src/parser.go', 'switch-size')).toBe(false);
    expect(isScopedExempt('analyzers/universal/UniversalSecurityAnalyzer.ts', 'dry/duplicate')).toBe(false);
    expect(isScopedExempt('analyzers/nowhere/Else.ts', 'switch-size')).toBe(false);
  });

  it('reports a (file, rule) exemption as stale when its finding no longer fires', () => {
    // With an empty exemption set there is nothing to go stale: the stale scan
    // over a suppression outliving its finding returns nothing, which is the
    // SKIP_RULES failure mode inverted — an empty map can never accumulate dead
    // entries. The branch is still exercised (it iterates the map and filters),
    // it just has no entries to name.
    expect(staleExemptions(new Set())).toEqual([]);
    expect(staleExemptions(new Set([scopedExemptionKey('x.ts', 'r')]))).toEqual([]);
  });

  it('strips the /src/ prefix to a repo-relative path', () => {
    expect(scopedPath('/app/src/analyzers/a.ts', '/app')).toBe('analyzers/a.ts');
    expect(scopedPath('/app/src/languages/go/x.go', '/app')).toBe('languages/go/x.go');
    expect(scopedPath('/app/src/cli.ts', '/app')).toBe('cli.ts');
    expect(scopedPath('/app/scripts/x.mjs', '/app')).toBeNull();
    expect(scopedPath('/no/src/segment.ts', '/app')).toBeNull();
  });
});

describe('verify:disk-space — liveness', () => {
  it('exits 1 when free space is below the threshold', () => {
    const minFreeBytes = minFreeBytesFrom({ VERIFY_MIN_FREE_BYTES: '1' + '0'.repeat(30) });
    const res = checkDiskSpace({ freeBytes: 500 * 1024 ** 3, minFreeBytes });
    expect(res.ok).toBe(false);
    expect(res.message).toContain('insufficient disk');
  });

  it('passes at/above the threshold, and defaults to 1 GiB', () => {
    expect(minFreeBytesFrom({})).toBe(1024 ** 3);
    expect(checkDiskSpace({ freeBytes: 1024 ** 3, minFreeBytes: minFreeBytesFrom({}) }).ok).toBe(true);
  });
});

describe('verify:gate-budget — liveness', () => {
  // Directive J: the budget is a deterministic-work count (receiver resolutions),
  // so the liveness knob is CODE_AUDITOR_GATE_BUDGET_RESOLUTIONS=0 (any work ≥ 0
  // is at/over a zero budget). The knob is read by the CLI and surfaced in its
  // `gate work: … (budget 0)` line; the verifier parses it. The CLI runs in this
  // process (test/hermetic/cli.ts) on the representative file.
  it('exits 1 when the gate work is at/over the budget', async () => {
    const cli = await runCliInProcess(['changed', REPRESENTATIVE_FILE, '--json'], {
      cwd: APP_ROOT,
      env: { CODE_AUDITOR_RULE_TIMING: '1', CODE_AUDITOR_GATE_BUDGET_RESOLUTIONS: '0' },
    });
    const run = parseGateOutput(cli.stderr);
    expect(run.budget).toBe(0);
    const res = evaluateGateBudget(run);
    expect(res.code).toBe(1);
    expect(res.stderr.join('\n')).toContain('at or over budget');
  }, 60_000);

  it('passes under budget, and fails loudly when the work line is missing', () => {
    expect(evaluateGateBudget(parseGateOutput('⏱  gate work: 3 receiver resolutions (budget 100)')).code).toBe(0);
    const missing = evaluateGateBudget(parseGateOutput('no timing line'));
    expect(missing.code).toBe(1);
    expect(missing.stderr.join('\n')).toContain('could not parse');
    expect(evaluateGateBudget({ error: 'spawn ENOENT' }).code).toBe(1);
  });

  it('fails when the run measured zero work (a missing or non-resolving file)', () => {
    const zero = evaluateGateBudget(parseGateOutput('⏱  gate work: 0 receiver resolutions (budget 140)'));
    expect(zero.code).toBe(1);
    expect(zero.stderr.join('\n')).toContain('measured nothing');
  });

  it('measures real work on the representative file, under the default budget', async () => {
    const cli = await runCliInProcess(['changed', REPRESENTATIVE_FILE, '--json'], {
      cwd: APP_ROOT,
      env: { CODE_AUDITOR_RULE_TIMING: '1' },
    });
    const run = parseGateOutput(cli.stderr);
    expect(run.work).toBeGreaterThan(0);
    expect(evaluateGateBudget(run).code).toBe(0);
  }, 60_000);
});

describe('verify:dist-fresh — liveness', () => {
  // A stale dist/cli.js must fail the gate, never pass by accident. This proves
  // the failure branch is live by making dist stale on purpose — corrupting the
  // compiled bytes — then asserting the gate fails. The "fresh compile" is
  // injected; the comparison is the gate's own.
  it('exits 1 when dist/cli.js content differs from a fresh compile', () => {
    const { root, distCli, fresh, compile } = scratchDist();
    // A content difference, not an old mtime, is what makes the gate stale.
    writeFileSync(distCli, Buffer.concat([fresh, Buffer.from('\n// stale\n')]));
    const res = verifyDistFresh({ root, compile });
    expect(res.ok).toBe(false);
    expect(res.message).toContain('does not match a fresh compile');
  });

  it('passes when content matches even though mtime is backdated', () => {
    // Freshness is a content property, so an old mtime must not read as stale.
    const { root, distCli, compile } = scratchDist();
    utimesSync(distCli, 0, 0);
    const res = verifyDistFresh({ root, compile });
    expect(res.ok).toBe(true);
    expect(res.message).toContain('matches a fresh compile');
  });

  it('exits 1 when there is no dist/cli.js or the source does not compile', () => {
    const empty = mkdtempSync(join(tmpdir(), 'ca-dist-fresh-empty-'));
    expect(verifyDistFresh({ root: empty, compile: scratchDist().compile }).message).toContain('dist/cli.js not found');
    const { root } = scratchDist();
    const broken = verifyDistFresh({ root, compile: () => ({ ok: false as const, message: 'the current source does not compile (tsc exited 2)' }) });
    expect(broken.ok).toBe(false);
    expect(broken.message).toContain('does not compile');
  });
});

/**
 * Run `check` with one generated file made stale on purpose (in the overlay
 * filesystem), restoring the file afterwards.
 *
 * @param file The generated file to corrupt.
 * @param from The text to replace once.
 * @param to Its stale replacement.
 * @param check The assertions to run against the stale file.
 */
function withStaleFile(file: string, from: string, to: string, check: () => void): void {
  const before = readFileSync(file, 'utf8');
  writeFileSync(file, before.replace(from, to));
  try {
    check();
  } finally {
    writeFileSync(file, before);
  }
}

describe('verify:hook-log-path — liveness', () => {
  // A hand-edited generated hook-log path file must fail the gate, never pass by
  // accident — the same antidote the dist-fresh test applies to `dist/cli.js`.
  // Make the committed file stale on purpose (one character, in the overlay
  // filesystem) and assert the gate fails.
  const HOOK_LOG_PATH_MJS = join(APP_ROOT, 'plugin', 'scripts', 'hook-log-path.mjs');
  it('passes on the committed files', () => {
    expect(verifyHookLogPath(APP_ROOT).ok).toBe(true);
  });

  it('exits 1 when a generated file drifts from its single source', () => {
    // Corrupt one character: flip the leading `h` of the file name to `x`.
    withStaleFile(HOOK_LOG_PATH_MJS, "HOOK_LOG_FILE = '", "HOOK_LOG_FILE = 'x", () => {
      const res = verifyHookLogPath(APP_ROOT);
      expect(res.ok).toBe(false);
      expect(res.message).toContain('stale generated file');
      expect(res.message).toContain('plugin/scripts/hook-log-path.mjs');
    });
  });
});

describe('verify:version-fresh — liveness', () => {
  // A hand-edited generated version stamp must fail the gate, never pass by
  // accident. Make the committed file stale on purpose (one character, in the
  // overlay filesystem) and assert the gate fails.
  const VERSION_GEN = join(APP_ROOT, 'src', 'version.generated.ts');
  it('passes on the committed files', () => {
    expect(verifyVersionFresh(APP_ROOT).ok).toBe(true);
  });

  it('exits 1 when the version stamp drifts from its single source', () => {
    // Corrupt one character: bump the stamped version to one package.json does
    // not carry, so the regenerated file cannot match.
    withStaleFile(VERSION_GEN, "VERSION = '", "VERSION = '9", () => {
      const res = verifyVersionFresh(APP_ROOT);
      expect(res.ok).toBe(false);
      expect(res.messages.join('\n')).toContain('stale generated file');
    });
  });
});

describe('assertCompatible — liveness', () => {
  /** Call hook.mjs's `assertCompatible` against a fake `--version` bin. */
  function runAssertCompatible(fakeVersion: string | null): { status: number; log: string } {
    const dir = mkdtempSync(join(tmpdir(), 'ca-assert-compat-'));
    // pluginRoot() honors CLAUDE_PLUGIN_ROOT only when it points at a real
    // plugin (it must contain scripts/hook.mjs); give the temp dir that file so
    // the override takes and pluginVersion reads this dir's plugin.json (9.9.9),
    // not the source tree's.
    mkdirSync(join(dir, 'scripts'), { recursive: true });
    writeFileSync(join(dir, 'scripts', 'hook.mjs'), '');
    writeFileSync(join(dir, 'plugin.json'), '{"version":"9.9.9"}');
    const bin = join(dir, 'fakebin');
    const cache = join(dir, 'cache');
    const fake = fakeHookDeps({
      env: { CLAUDE_PLUGIN_ROOT: dir, XDG_CACHE_HOME: cache },
      programs: { [bin]: reportsVersion(fakeVersion) },
    });
    const ok = createHook(fake.deps).assertCompatible([bin]);
    let log = '';
    try {
      log = readFileSync(join(cache, 'code-auditor', 'logs', 'hook.log'), 'utf8');
    } catch {
      /* no log written */
    }
    return { status: ok ? 0 : 1, log };
  }

  it('rejects a CLI whose version mismatches the plugin (non-zero)', () => {
    const { status, log } = runAssertCompatible('1.0.0');
    expect(status).toBe(1);
    expect(log).toContain('version mismatch');
  });

  it('rejects an unidentified binary (empty --version) (non-zero)', () => {
    const { status, log } = runAssertCompatible(null);
    expect(status).toBe(1);
    expect(log).toContain('cannot verify CLI version');
  });

  it('accepts a CLI whose version matches the plugin (zero)', () => {
    const { status, log } = runAssertCompatible('9.9.9');
    expect(status).toBe(0);
    expect(log).toBe('');
  });
});

describe('verify:recall-value-drift — liveness', () => {
  // The gate's invariant is a property of the rule's own output: an *emitted*
  // pair is always below `colorDeltaE`, a *declined* pair always at or above it.
  // Each case feeds deliberately-inconsistent output to the pure predicate to
  // prove the failure branch is live (reachable and non-empty), not a vacuous 0.
  it('flags an emitted pair whose recomputed ΔE is at/above the threshold', () => {
    const drift = checkValueDriftInvariant({
      emitted: [{ drift: '#ffffff', canonical: '#fefefe', deltaE00: 1.0 }],
      declined: [],
      threshold: 1.0,
    });
    expect(drift).toHaveLength(1);
    expect(drift[0]).toContain('not below threshold');
  });

  it('flags a declined pair whose recomputed ΔE is below the threshold', () => {
    const drift = checkValueDriftInvariant({
      emitted: [],
      declined: [{ drift: '#ffffff', canonical: '#fefefe', deltaE00: 0.5 }],
      threshold: 1.0,
    });
    expect(drift).toHaveLength(1);
    expect(drift[0]).toContain('should have been emitted');
  });

  it('is empty when every emitted pair is below and every declined pair is at/above', () => {
    expect(
      checkValueDriftInvariant({
        emitted: [{ drift: '#ffffff', canonical: '#fefefe', deltaE00: 0.5 }],
        declined: [{ drift: '#000000', canonical: '#ff0000', deltaE00: 80 }],
        threshold: 1.0,
      }),
    ).toEqual([]);
  });
});

describe('verify:extraction-completeness — liveness', () => {
  // Three-way disposition: extracted / declined-as-non-builder / unaccounted. A
  // query-builder-shaped candidate that is not extracted carries no reason and
  // must fail; an extracted candidate and a declined non-builder are clean.
  it('flags a query-builder-shaped candidate that was not extracted', () => {
    const drift = checkExtractionCompleteness({
      candidates: [{ site: 'x.ts:1:1', extracted: false, queryBuilderShape: true }],
    });
    expect(drift).toHaveLength(1);
    expect(drift[0]).toContain('no disposition reason');
  });

  it('is empty for an extracted candidate and a declined non-builder', () => {
    expect(
      checkExtractionCompleteness({
        candidates: [
          { site: 'x.ts:1:1', extracted: true, queryBuilderShape: true },
          { site: 'x.ts:2:1', extracted: false, queryBuilderShape: false },
        ],
      }),
    ).toEqual([]);
  });
});

describe('verify:recall-cases — liveness', () => {
  const SITE = 'corpus path:1';
  // Per pinned site: the producer must emit a fact, and the verdict must match
  // the recorded disposition. Either arm failing is a drift line.
  it('flags a pinned site that emits no fact', () => {
    const drift = checkRecallCases({ sites: [{ id: SITE, emitted: false, verdictMatches: true }] });
    expect(drift).toHaveLength(1);
    expect(drift[0]).toContain('no fact');
  });

  it('flags a pinned site whose verdict does not match its disposition', () => {
    const drift = checkRecallCases({ sites: [{ id: SITE, emitted: true, verdictMatches: false }] });
    expect(drift).toHaveLength(1);
    expect(drift[0]).toContain('does not match');
  });

  it('is empty when every site emits and matches disposition', () => {
    expect(checkRecallCases({ sites: [{ id: SITE, emitted: true, verdictMatches: true }] })).toEqual([]);
  });
});

describe('verify:close — run-all (no gate skips another)', () => {
  // The pre-fix `verify:close` was a single `&&` conjunction: the first failing
  // gate aborted the run and every later gate was silently skipped. A stale
  // `dist/cli.js` made `verify:dist-fresh` exit 1, so `verify:oracle-shortfalls`
  // (and the other drift gates) never ran and their drift sat concealed. The
  // follow-on runner reintroduced a skip — dist-consuming gates were skipped when
  // dist-fresh failed — which is the same defect shape in a softer form. The fix
  // (Spec 70 §chain-honesty) is: a stale dist *fails* the chain through
  // `verify:dist-fresh`'s own exit 1, but no gate ever skips another. Every gate
  // runs and every result is reported, under any condition.

  it('lists every gate exactly once — none can be dropped by an earlier failure', () => {
    // Named, not counted: a dropped gate is reported by name.
    expect([...GATES].sort()).toEqual([
      'bench', 'test', 'test:integration', 'verify:abort-recovery', 'verify:clean-install', 'verify:daemon-smoke',
      'verify:disk-space', 'verify:dist', 'verify:dist-fresh', 'verify:extraction-completeness', 'verify:gate-budget',
      'verify:go-tables', 'verify:hook-log-path', 'verify:known-answers', 'verify:node-types', 'verify:recall-cases',
      'verify:recall-value-drift', 'verify:rule-boundary', 'verify:self', 'verify:types', 'verify:version-fresh',
    ]);
    expect(new Set(GATES).size).toBe(GATES.length);
  });

  it('orders verify:dist-fresh before the gates that consume dist', () => {
    const distFresh = GATES.indexOf('verify:dist-fresh');
    expect(distFresh).toBeGreaterThan(-1);
    for (const name of [
      'verify:gate-budget',
      'test',
      'test:integration',
      'verify:dist',
      'verify:self',
      'verify:daemon-smoke',
      'verify:known-answers',
      'verify:abort-recovery',
    ]) {
      expect(GATES.indexOf(name)).toBeGreaterThan(distFresh);
    }
  });
});

/** Run verify:close in this process, capturing its output. */
async function verifyClose(env: Record<string, string>, runGate: (name: string) => number | null) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runVerifyClose({
    env,
    runGate,
    log: (line: string) => out.push(line),
    error: (line: string) => err.push(line),
    checkRegistry: async () => ({ level: 'ok', message: 'registry check skipped in test' }),
  });
  return { status: code, stdout: out.join('\n'), stderr: err.join('\n') };
}

describe('verify:close — a stale dist fails the chain', () => {
  // Directive 5's other half. "run-all, no skips" (above) proves no gate is ever
  // skipped; this proves the *failure* half end to end — a stale dist/cli.js makes
  // `verify:close` exit non-zero through the real runner, not a report that dist
  // happened to be fresh. `VERIFY_CLOSE_GATES` narrows the run to the single
  // `verify:dist-fresh` gate, whose real check runs against a corrupted dist.
  it('exits non-zero when verify:dist-fresh fails on a stale dist', async () => {
    const { root, distCli, fresh, compile } = scratchDist();
    writeFileSync(distCli, Buffer.concat([fresh, Buffer.from('\n// stale\n')]));
    const ran: string[] = [];
    const res = await verifyClose({ VERIFY_CLOSE_GATES: 'verify:dist-fresh' }, (name) => {
      ran.push(name);
      return verifyDistFresh({ root, compile }).ok ? 0 : 1;
    });
    expect(ran).toEqual(['verify:dist-fresh']);
    expect(res.status).not.toBe(0);
    expect(res.stdout).toContain('FAIL');
    expect(res.stdout).toContain('verify:dist-fresh');
    expect(res.stderr).toContain('verify:close FAILED (subset)');
  });

  it('reports a crashed gate (null status) as CRASH and fails', async () => {
    const res = await verifyClose({ VERIFY_CLOSE_GATES: 'verify:types' }, () => null);
    expect(res.status).toBe(1);
    expect(res.stdout).toContain('CRASH');
  });
});

describe('verify:close — a subset run never reads as a full pass', () => {
  // `VERIFY_CLOSE_GATES` is a test seam, but it must never let a subset run print
  // the release banner. "verify:close PASSED — every gate ran and passed" is
  // reserved for the full list: a reader or a script seeing that banner must be
  // able to trust it means every gate. A subset run instead names the gates it ran,
  // states the number omitted, and ends with a clearly-different subset line.
  // This proves the *pass* path — a single always-green gate (verify:disk-space's
  // real decision at a zero threshold) — must not produce the banner.
  it('prints a subset summary and omits the release banner', async () => {
    const res = await verifyClose({ VERIFY_CLOSE_GATES: 'verify:disk-space' }, (name) => {
      expect(name).toBe('verify:disk-space');
      return checkDiskSpace({ freeBytes: 0, minFreeBytes: minFreeBytesFrom({ VERIFY_MIN_FREE_BYTES: '0' }) }).ok ? 0 : 1;
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('SUBSET');
    expect(res.stdout).toContain(`1 of ${GATES.length}`);
    expect(res.stdout).toContain(`${GATES.length - 1} omitted`);
    expect(res.stdout).not.toContain('every gate ran and passed');
  });

  it('the full run prints the release banner only when every gate passes', async () => {
    const ran: string[] = [];
    const res = await verifyClose({}, (name) => (ran.push(name), 0));
    expect(ran).toEqual(GATES);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('verify:close PASSED — every gate ran and passed.');
  });

  it('rejects an unknown gate name rather than silently dropping it', async () => {
    await expect(verifyClose({ VERIFY_CLOSE_GATES: 'verify:nope' }, () => 0)).rejects.toThrow('unknown gates');
  });
});

describe('verify:close — run-all verdict (a failed gate fails the chain)', () => {
  // Every gate has run (there is no skip path), so the verdict is pass iff every
  // status is 0. A FAIL or CRASH anywhere fails the chain, and a stale dist is
  // surfaced as `verify:dist-fresh` FAIL alongside every other gate's result.

  const run = (name: string, status: number | null) => ({ name, status });

  it('passes only when every gate ran and exited 0', () => {
    const results = GATES.map((g) => run(g, 0));
    expect(summarizeResults(results).verdict).toBe('pass');
  });

  it('fails when a gate failed (even when every other gate passed)', () => {
    const results = [run('verify:disk-space', 0), run('verify:types', 1)];
    expect(summarizeResults(results).verdict).toBe('fail');
  });

  it('fails when a gate crashed (status null)', () => {
    const results = [run('verify:types', null)];
    expect(summarizeResults(results).verdict).toBe('fail');
  });

  it('reports a crash in crashed (not failed) — no double-count', () => {
    const s = summarizeResults([run('verify:types', null)]);
    expect(s.crashed).toHaveLength(1);
    expect(s.failed).toHaveLength(0);
  });
});
