/**
 * The TS/JS `style-declarations` producer: the language reader
 * (readers/stylesSource.ts), given the project's Tailwind theme tokens. Those
 * come from the project's config files, so they are resolved here, through
 * the memoized `loadTailwindConfig` (a cache hit on every file after the first).
 */

import type { AstFile } from './types.js';
import type { StyleDeclarationsFile } from '../facts/styles.js';
import { loadTailwindConfig } from '../styles/tailwindConfigLoader.js';
import { readSourceStyles } from '../languages/readers/stylesSource.js';

/**
 * Extract the per-file styles fact from one parsed TS/JS file.
 *
 * @param file - The parsed TS/JS file whose styles are extracted.
 * @returns A single-element fact with the file's declarations and class usage.
 */
export function extractStylesSource(file: AstFile): StyleDeclarationsFile[] {
  const tailwindTokens = file.projectRoot ? loadTailwindConfig(file.projectRoot).tokens : undefined;
  return readSourceStyles(file, tailwindTokens);
}
