/**
 * Spec 68 §2.1 — the migrated-rules registry is the progress metric.
 *
 * One failing assertion stands in for the whole migration: `MIGRATED_RULES`
 * holds only rules that satisfy all four migration conditions (`analyze(ctx)`,
 * all declared facts live, old analyzer path deleted, parity test pinned), and
 * its size must reach 97. It reads 0 today — no rule is fully migrated — and
 * goes green at 97. A red test drives the migration; a compile error would
 * block every other test, and a false `facts: []` declaration would lie about
 * it. The count is the metric, and it is deliberately red until the last rule
 * lands.
 */

import { describe, it, expect } from 'vitest';
import { MIGRATED_RULES } from '../phase/rules/registry.js';

describe('Spec 68 §2.1 — the migrated-rules registry', () => {
  it('holds all 118 rules once migration is complete (97 less the three retired dependency-graph suggestions, plus value-documentation, silenced-check, type-escape, work-marker, debugger-statement, debug-print, stub-body, empty-catch, test-environment-branch, unreachable-code, constant-condition, weakened-test, nil-error-return, undeclared-import, harness-tampering, deprecated-call, dropped-error, fixture-special-case, weakened-config, always-true-check, conditional-assertion, mocked-subject, flaky-mask and floating-promise)', () => {
    expect(MIGRATED_RULES.length).toBe(118);
  });
});
