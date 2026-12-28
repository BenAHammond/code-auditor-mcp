/**
 * Spec 68 §3.2 — the TS/JS `style-declarations` FileProcessor extraction.
 *
 * `stylesCss.ts` reads stylesheets (`.css`/`.scss` via the CSS AST
 * extractors). This module is the other half: it extracts CSS-in-JS, inline
 * styles, and Tailwind class-attribute declarations from the TS/JS AST stage 1
 * already parsed. Like the stylesheet producer, it is the only reader of these
 * declarations; the style index is written from its output.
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
import { extractDeclarations, collectGlobalStyleBlocks } from '../css/styleDeclarations.js';
import { tokensFromEmbeddedStyles } from '../css/embeddedTokens.js';
import { extractClassUsage } from '../css/classUsage.js';
import { harvestCssInJsStyleClasses } from '../css/cssInJsHarvest.js';

/**
 * Read the per-file styles fact from one parsed TS/JS file.
 *
 * @param file - The parsed TS/JS file whose styles are read.
 * @param tailwindTokens - The project's Tailwind theme tokens, when it has a config.
 * @returns A single-element fact with the file's declarations, custom-property tokens and class usage.
 */
export function readSourceStyles(
  file: ReaderFile,
  tailwindTokens: TailwindThemeTokens | undefined,
): StyleDeclarationsFile[] {
  return [{
    declarations: extractDeclarations(file.file, file.source, file.ast, tailwindTokens),
    // `createGlobalStyle\`:root { --ink: … }\`` declares tokens like a stylesheet;
    // a custom property in one component's `styled.div` body is that element's own.
    tokens: tokensFromEmbeddedStyles(file.file, collectGlobalStyleBlocks(file.ast, file.source).map((body) => ({ body, lang: 'css' as const }))),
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
