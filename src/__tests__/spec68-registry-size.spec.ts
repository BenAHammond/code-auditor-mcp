/**
 * The rule registry's size is pinned, so adding or retiring a rule is a
 * deliberate edit to this count.
 */

import { describe, it, expect } from 'vitest';
import { MIGRATED_RULES } from '../phase/rules/registry.js';

describe('Spec 68 §2.1 — the migrated-rules registry', () => {
  it('holds all 118 rules once migration is complete (97 less the three retired dependency-graph suggestions, plus value-documentation, silenced-check, type-escape, work-marker, debugger-statement, debug-print, stub-body, empty-catch, test-environment-branch, unreachable-code, constant-condition, weakened-test, nil-error-return, undeclared-import, harness-tampering, deprecated-call, dropped-error, fixture-special-case, weakened-config, always-true-check, conditional-assertion, mocked-subject, flaky-mask and floating-promise)', () => {
    expect(MIGRATED_RULES.length).toBe(118);
  });
});
