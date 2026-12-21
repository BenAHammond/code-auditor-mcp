/**
 * Plain facts about calls between functions: the obligations a function's
 * calls imply. Readers produce them; the convention miners read them.
 */

/** One discharge: `consequent` is called on the value `antecedent` produced. */
export type CallDischarge = readonly [antecedent: string, consequent: string];

/** One call of a binding imported from another module. */
export interface ImportedCall {
  /** The name the declaring module exports (`default` for a default import). */
  imported: string;
  /** The import specifier (TS) or import path (Go). */
  specifier: string;
  /** The call as written, e.g. `ioutil.ReadFile` or `getUser`. */
  construct: string;
  line: number;
  column: number;
}

/** One bare call statement whose callee may return a promise. */
export interface FloatingCall {
  line: number;
  column: number;
  callee: string;
  /** Set when the callee is declared async in this file. */
  local: boolean;
  /** For an imported callee: its exported name and module specifier. */
  imported?: string;
  specifier?: string;
}
