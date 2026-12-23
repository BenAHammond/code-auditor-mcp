/**
 * Spec-19 item 25 — duplicate-string-literal useless positive.
 * Test fixture name string "test-user-001" repeated.
 * Verdict: USELESS — test fixture identifiers repeated by design.
 * "test-user-001" repeats 4 times, but a bare slug is vocabulary, not a value
 * with content, so duplicate-string-literal does not report it. Produces 0
 * violations.
 */

const USER_A = "test-user-001";
const USER_B = "test-user-001";
const USER_C = "test-user-001";
const USER_D = "test-user-001";

export function createTestUsers(): string[] {
  return [USER_A, USER_B, USER_C, USER_D];
}
