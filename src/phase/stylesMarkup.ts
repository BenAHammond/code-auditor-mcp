/**
 * The markup `style-declarations` producer: the language reader
 * (readers/stylesMarkup.ts), given the project's Tailwind theme tokens. Those
 * come from the project's config files, so they are resolved here, through
 * the memoized `loadTailwindConfig`.
 */

import type { ParsedFile } from './types.js';
import type { StyleDeclarationsFile } from '../facts/styles.js';
import { loadTailwindConfig } from '../styles/tailwindConfigLoader.js';
import { readMarkupStyles } from '../languages/readers/stylesMarkup.js';

/**
 * Extract the per-file styles fact from one markup component file.
 *
 * @param file - The parsed markup file whose styles are extracted.
 * @returns A single-element fact with the file's declarations and class usage.
 */
export function extractStylesMarkup(file: ParsedFile): StyleDeclarationsFile[] {
  const tailwindTokens = file.projectRoot ? loadTailwindConfig(file.projectRoot).tokens : undefined;
  return readMarkupStyles(file, tailwindTokens);
}
