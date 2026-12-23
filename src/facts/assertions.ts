/** Facts about test assertions. */

/** The construct an assertion is conditional on. */
export type AssertionGuard = 'if' | 'ternary' | 'logical' | 'catch' | 'promise-catch';

/** One conditional assertion. */
export interface ConditionalAssertion {
  line: number;
  column: number;
  /** The assertion's callee, e.g. `expect` or `assert.equal`. */
  call: string;
  guard: AssertionGuard;
}

/** A module a test mocks wholesale (`vi.mock('./x')`), replacing the subject under test. */
export interface MockedSubject {
  line: number;
  column: number;
  /** The mocking call, e.g. `vi.mock`. */
  call: string;
  /** The module specifier as written. */
  specifier: string;
}
