/**
 * Style intelligence types.
 *
 * Defines the normalized declaration, design token, and class-usage models
 * that the style extraction, indexing, and analyzer layers share.
 *
 * Part of Spec 10 — Style Intelligence.
 */

export type { NormalizedDeclaration, StyleToken, StyleClassUsage, NormalizedValue, StyleMechanism, NormalizedColor, NormalizedLength, NormalizedLiteral } from '../facts/styles.js';
import type { NormalizedDeclaration, StyleToken, StyleClassUsage, NormalizedValue, StyleMechanism, NormalizedColor, NormalizedLength, NormalizedLiteral } from '../facts/styles.js';


// ---------------------------------------------------------------------------
// Style Mechanism
// ---------------------------------------------------------------------------


// ---------------------------------------------------------------------------
// Normalized Value
// ---------------------------------------------------------------------------





// ---------------------------------------------------------------------------
// Normalized Declaration
// ---------------------------------------------------------------------------


// ---------------------------------------------------------------------------
// Design Token
// ---------------------------------------------------------------------------


// ---------------------------------------------------------------------------
// Class Usage
// ---------------------------------------------------------------------------


// ---------------------------------------------------------------------------
// Unread Stylesheet Source (Spec 45 R5)
// ---------------------------------------------------------------------------

/**
 * A stylesheet source the indexer could not read. When any exist, the
 * `styles/undefined-class` detector still fires, but each finding carries this
 * list as context so "undefined" reads as "not defined in any *read* stylesheet"
 * rather than a definitive whole-project assertion.
 */
export interface UnreadStyleSource {
  /** File path (project-relative or absolute, as recorded). */
  filePath: string;
  /** Why the stylesheet could not be read (e.g. "read failed: <msg>", "unsupported dialect: sass"). */
  reason: string;
}
