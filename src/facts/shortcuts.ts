/**
 * Plain facts the shortcut rules judge: a branch that returns a literal for a
 * literal input, as each language's reader projects it.
 */

/** One literal: its source text and its kind. */
export interface FixtureLiteral {
  text: string;
  kind: 'string' | 'number';
  /** The string's characters or the number's value, as a string. */
  value: string;
}

/** One `if (x === A) return B` with non-trivial literals. */
export interface SpecialCase {
  line: number;
  column: number;
  compared: FixtureLiteral;
  returned: FixtureLiteral;
}
