/**
 * Spec 68 §3.2 — the TS/JS `style-declarations` FileProcessor extraction.
 *
 * `stylesCss.ts` re-homes the `styles-css` visitor (`.css`/`.scss` via the CSS
 * AST extractors). This module re-homes the *other* half of the style pipeline:
 * the `styles-source` visitor (`createStylesSourceVisitor` in
 * pipelineAdapters.ts), which extracts CSS-in-JS, inline styles, and Tailwind
 * class-attribute declarations from the TS/JS AST stage 1 already parsed.
 *
 * The visitor's `visit` body was only async to lazy-load `extractDeclarations`
 * / `extractClassUsage` and avoid a circular import; the extraction itself is
 * synchronous and takes the already-parsed AST. This processor calls them
 * directly and returns the per-file fact the styles rules read.
 *
 * `classUsage` is extracted here because the styles-source visitor emitted it
 * alongside declarations — the `undefined-class` rule (deferred, not in this
 * slice) reads it. The eight migrated rules read only `declarations` + `tokens`,
 * but the fact shape carries all three for parity with the CSS producer and so
 * `undefined-class` can land on the same fact without a shape change.
 *
 * Tailwind utility expansion needs the project's theme tokens (`className=
 * "flex"` must expand to `display: flex`, not record a `class: flex` literal).
 * The tokens are corpus-level, one per project, and resolving them reads the
 * project's config files, so the caller passes them in (phase/stylesSource.ts).
 */

import type { ReaderFile } from '../readerFile.js';
import type { StyleDeclarationsFile, TailwindThemeTokens } from '../../facts/styles.js';
import { extractDeclarations } from '../css/styleDeclarations.js';
import { extractClassUsage } from '../css/classUsage.js';
import { harvestCssInJsStyleClasses } from '../css/cssInJsHarvest.js';

/**
 * Read the per-file styles fact from one parsed TS/JS file.
 *
 * @param file - The parsed TS/JS file whose styles are read.
 * @param tailwindTokens - The project's Tailwind theme tokens, when it has a config.
 * @returns A single-element fact with the file's declarations and class usage.
 */
export function readSourceStyles(
  file: ReaderFile,
  tailwindTokens: TailwindThemeTokens | undefined,
): StyleDeclarationsFile[] {
  return [{
    declarations: extractDeclarations(file.file, file.adapter, file.source, file.ast, tailwindTokens),
    tokens: [],
    classUsage: extractClassUsage(file.file, file.source),
    // TS/JS source carries its defined classes in `definedClasses`, harvested by
    // routing each CSS-in-JS template body through the CSS parser
    // (`harvestCssInJsStyleClasses`) — the same parser path markup `<style>`
    // blocks use, so keyframes are excluded structurally, not by a selector scan.
    definedClasses: harvestCssInJsStyleClasses(file.file, file.source, file.ast),
    // No content-level `<style lang>` reason exists in TS/JS CSS-in-JS source —
    // that reason is markup-only, produced by `readMarkupStyles`.
    unreadSources: [],
  }];
}
