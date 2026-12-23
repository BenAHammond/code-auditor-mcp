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
