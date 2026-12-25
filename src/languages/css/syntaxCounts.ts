/**
 * CSS / SCSS raw syntax counts: the "dumb" half of the style-declarations
 * completeness oracle (src/phase/oracles.ts).
 */
import type { ReaderFile } from '../readerFile.js';
import { type SyntaxCount } from '../syntaxCounts.js';

/** style-declarations (css/scss) — count `declaration` nodes off the CSS AST.
 *  An upper bound, not exact: the producer projects only declarations inside a
 *  `rule_set` (skipping `@keyframes`/`@font-face`/`@page` declarations) and may
 *  expand a shorthand into several, so a declaration outside a rule_set is a
 *  positive residual.
 *
 * @param file The parsed file to count over.
 * @returns The number of `declaration` nodes off the CSS AST.
 */
export function countCssDeclarations(file: ReaderFile): number {
  const ast = file.ast;
  return file.adapter.findNodes(ast, {
    custom: (n) => n.type === 'declaration',
  }).length;
}

// ── Coarse upper-bound oracles (Spec 69 R1 correction) ───────────────────────
// These are the *over-counting* oracles the R1 correction demands for the
// producers originally marked `none` on a "no exact counter exists" judgement.
// The bar is not exactness but the upper bound: an oracle counts a dumber
// superset of the same input, the residual (expected − actual) is pinned by the
// aggregate gate, and a movement in `actual` is the regression signal — exactly
// how `batch-functions` (counts every function node against the ~0–21 functions
// that hold a `.batch(`) already works. A large residual is by design, not a
// defect; the per-kind `composition` note records what it is made of.


/** CSS's raw syntax counts, by the oracle they serve. */
export const CSS_SYNTAX_COUNTS: Readonly<Record<string, SyntaxCount>> = {
  declarations: countCssDeclarations,
};
