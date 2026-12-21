/**
 * Plain facts about calls between functions: the obligations a function's
 * calls imply. Readers produce them; the convention miners read them.
 */

/** One discharge: `consequent` is called on the value `antecedent` produced. */
export type CallDischarge = readonly [antecedent: string, consequent: string];
