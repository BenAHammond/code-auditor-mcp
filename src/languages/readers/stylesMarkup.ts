/**
 * Spec 68 §3.2 — the markup `style-declarations` FileProcessor extraction.
 *
 * `stylesCss.ts` re-homes the `styles-css` visitor (`.css`/`.scss` via the CSS
 * AST extractors) and `stylesSource.ts` the `styles-source` visitor (CSS-in-JS /
 * inline / Tailwind in the TS/JS AST stage 1 already parsed). This module
 * re-homes the *third* half: markup component files (`.astro`/`.vue`/`.svelte`/
 * `.html`) that have no language adapter, which the legacy `styleIndexer` read
 * via regex (`extractForFile` + `extractClassUsage`).
 *
 * The extraction is the same regex path the legacy indexer ran: `extractDeclarations`
 * dispatches to `extractFromHTML` for markup (embedded `<style>` blocks + class
 * attributes), and `extractClassUsage` reads `class`/`className` attributes. The
 * reader takes only the file's path and text (there is no AST) and returns
 * the same `StyleDeclarationsFile` shape the CSS and source readers do, so the
 * nine migrated styles rules read one uniform fact and markup files are not
 * silently dropped (the `.astro` undefined-class regression).
 *
 * Tailwind utility expansion needs the project's theme tokens. Resolving them
 * reads the project's config files, so the caller does it and passes them in
 * (phase/stylesMarkup.ts).
 */

import type { ReaderFile } from '../readerFile.js';
import type { StyleDeclarationsFile, UnreadStyleSourceFact, TailwindThemeTokens } from '../../facts/styles.js';
import { extractDeclarations, collectStyleBlocks } from '../css/styleDeclarations.js';
import { tokensFromEmbeddedStyles } from '../css/embeddedTokens.js';
import { extractClassUsage } from '../css/classUsage.js';
import { harvestMarkupStyleClasses } from '../css/markupStyleHarvest.js';

/**
 * Read the per-file styles fact from one markup component file (regex, no AST).
 *
 * @param file - The markup file's path and text.
 * @param tailwindTokens - The project's Tailwind theme tokens, when it has a config.
 * @returns A single-element fact with the file's declarations, custom-property tokens and class usage.
 */
export function readMarkupStyles(
  file: Pick<ReaderFile, 'file' | 'source'>,
  tailwindTokens: TailwindThemeTokens | undefined,
): StyleDeclarationsFile[] {
  // The content-level `<style lang="…">` unread reasons are collected here, from
  // the same `extractDeclarations` pass that already reads the file's content —
  // the `unread-style-sources` producer flattens them, so it no longer re-parses
  // markup files through the `style_unread_sources` index table.
  const unreadSources: UnreadStyleSourceFact[] = [];
  return [{
    declarations: extractDeclarations(file.file, file.source, undefined, tailwindTokens, unreadSources),
    // `:root { --ink: … }` in a `<style>` block is a token like one in a stylesheet.
    tokens: tokensFromEmbeddedStyles(file.file, collectStyleBlocks(file.source)),
    classUsage: extractClassUsage(file.file, file.source),
    // Defined classes come from the CSS parser (not the regex selector scan),
    // so keyframe percentages and other non-class dots never enter the catalog.
    definedClasses: harvestMarkupStyleClasses(file.file, file.source),
    unreadSources,
  }];
}
