/**
 * Spec 68 §3.2 — the `styles-css` FileProcessor extraction.
 *
 * Re-homes `createStylesCssVisitor` (pipelineAdapters.ts) as a pure per-file
 * processor. The visitor's `visit` body was only async to lazy-load the CSS
 * extractors and avoid a circular import; the extraction itself is synchronous
 * and takes the already-parsed AST. This processor calls the three extractors
 * directly — `extractDeclarationsFromCSSAst`, `extractTokensFromCSSAst`,
 * `extractClassUsageFromCSSAst` — and returns the per-file fact the styles
 * rules read (declarations + tokens + classUsage, each with `filePath` baked
 * in).
 *
 * The `file` field on `ReaderFile` is the path, and `adapter` is the CSS/SCSS
 * adapter that parsed it; both are exactly what the extractors expect. No
 * `sourceCode` re-derivation and no second parse — the AST lives only here.
 */

import { harvestDefinedClasses } from '../css/definedClasses.js';
import type { ReaderFile } from '../readerFile.js';
import type { StyleDeclarationsFile } from '../../facts/styles.js';
import {
  extractDeclarationsFromCSSAst,
  extractTokensFromCSSAst,
  extractClassUsageFromCSSAst,
} from '../css/cssAstExtractor.js';

/**
 * Extract the per-file styles fact from one parsed CSS/SCSS file.
 *
 * @param file - The parsed CSS/SCSS file whose declarations are extracted.
 * @returns The file's declarations, tokens, and class usage.
 */
export function extractStylesCss(file: ReaderFile): StyleDeclarationsFile {
  const declarations = extractDeclarationsFromCSSAst(file.ast, file.adapter, file.file, file.source);
  const classUsage = extractClassUsageFromCSSAst(file.ast, file.adapter, file.file, file.source);
  return {
    declarations,
    tokens: extractTokensFromCSSAst(file.ast, file.adapter, file.file, file.source),
    classUsage,
    // The classes the stylesheet defines, from the parser walk in `classUsage`
    // (every style reader carries its harvest here for `defined-classes`).
    definedClasses: harvestDefinedClasses(declarations, classUsage, true),
    // No content-level `<style lang>` reason exists in a CSS/SCSS file — that
    // reason is markup-only, produced by `extractStylesMarkup`.
    unreadSources: [],
  };
}
